#!/usr/bin/env python3
"""PTY: a search with no match stays readable when the terminal shrinks. Removes nothing."""
import fcntl
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time

REPO = Path(__file__).resolve().parent.parent
bun = shutil.which("bun")
if not bun:
    raise SystemExit("bun is required")

with tempfile.TemporaryDirectory(prefix="sweep-small-pty-") as owned:
    root = Path(owned)
    (root / "home").mkdir()
    for name in ("alpha", "bravo"):
        (root / name / "node_modules").mkdir(parents=True)
        (root / name / "node_modules/file").write_text(name)
    (root / ".sweeprc").write_text("{}\n")
    master, slave = pty.openpty()

    def resize(columns, rows):
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))

    resize(100, 30)
    env = {**os.environ, "TERM": "xterm-256color", "HOME": str(root / "home"), "XDG_CONFIG_HOME": str(root / "config"),
           "SWEEP_CONFIG_DIR": str(root / "config")}

    def claim_terminal():
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)  # a resize only signals the controlling terminal's group

    proc = subprocess.Popen([bun, str(REPO / "apps/cli/dist/sweep.js"), "ui", owned, "--view", "full", "--engine", "js"],
                            cwd=REPO, env=env, stdin=slave, stdout=slave, stderr=slave, preexec_fn=claim_terminal)
    os.close(slave)
    output = bytearray()

    def text():
        return re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", output.decode(errors="replace"))

    def wait_for(*wanted, timeout=10):
        deadline = time.monotonic() + timeout
        while not all(part in text() for part in wanted):
            if proc.poll() is not None:
                raise SystemExit(f"UI exited early: {proc.returncode}")
            if time.monotonic() > deadline:
                raise SystemExit(f"timed out waiting for {wanted}; screen wrote: {text()[-1500:]!r}")
            if select.select([master], [], [], 0.05)[0]:
                try:
                    output.extend(os.read(master, 65536))
                except OSError:
                    raise SystemExit(f"UI exited early: {text()[-1500:]!r}") from None

    try:
        wait_for("node_modules", "alpha")
        os.write(master, b"/")
        wait_for("SEARCH")
        os.write(master, b"zzz")
        wait_for('No artifacts match "zzz".', "esc clears the filter")
        for columns, rows in ((40, 12), (60, 20), (40, 12)):
            output.clear()
            resize(columns, rows)
            wait_for('No artifacts match "zzz".', "esc clears the filter")
        if not all((root / name / "node_modules/file").exists() for name in ("alpha", "bravo")):
            raise SystemExit("the search removed something")
        print("ok: the no-results notice stays whole at 40x12 and 60x20")
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5)
        os.close(master)
