#!/usr/bin/env python3
"""POSIX fault injection: Ctrl+Z/SIGTSTP suspends host and native apply together."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import pty
import select
import tempfile
import time

REPO = Path(__file__).resolve().parent.parent
if os.name == "nt":
    raise SystemExit("suspension qualification is POSIX-only")
bun = shutil.which("bun")
if not bun:
    raise SystemExit("bun is required")
cli = REPO / "apps/cli/dist/sweep.js"
engine_binary = REPO / "target/release/sweep-engine"
if not cli.exists() or not engine_binary.exists():
    raise SystemExit("build the CLI and release native engine first")
base = Path(os.environ.get("SWEEP_TEST_TMP", "/var/tmp"))
base.mkdir(parents=True, exist_ok=True)

def count(path: Path) -> int:
    try:
        return sum(1 for _ in path.iterdir())
    except FileNotFoundError:
        return 0

with tempfile.TemporaryDirectory(prefix="sweep-apply-suspend-", dir=base) as owned:
    root = Path(owned)
    artifact = root / "alpha/node_modules"
    artifact.mkdir(parents=True)
    for index in range(50000):
        (artifact / f"entry-{index:05d}").write_bytes(b"x")
    config = root / "config"
    env = {
        **os.environ,
        "HOME": str(root / "home"),
        "TMPDIR": str(root / "tmp"),
        "XDG_CONFIG_HOME": str(config),
        "SWEEP_CONFIG_DIR": str(config),
        "SWEEP_ENGINE_PATH": str(engine_binary),
        "PS1": "SWEEPTEST>",
    }
    (root / "home").mkdir()
    (root / "tmp").mkdir()
    # A real Ctrl+Z is terminal input, not a direct signal. Run the CLI as a
    # foreground job of an interactive shell so the session is not orphaned;
    # otherwise Linux correctly discards terminal stop signals. The shell stays
    # in a separate process group and later receives `fg`, exactly like a user.
    shell = shutil.which("bash") or shutil.which("sh")
    if not shell:
        raise SystemExit("bash or sh is required")
    pid, master = pty.fork()
    if pid == 0:
        os.chdir(REPO)
        os.execvpe(shell, [shell, "--noprofile", "--norc", "-i"], env)
    output = bytearray()

    def drain():
        while select.select([master], [], [], 0)[0]:
            try:
                output.extend(os.read(master, 65536))
            except OSError:
                break
            if len(output) > 1024 * 1024:
                raise RuntimeError("PTY output ceiling exceeded")

    def shell_dead():
        done, _status = os.waitpid(pid, os.WNOHANG)
        return done == pid

    time.sleep(0.2)
    drain()
    command = f"{bun} {cli} clean {root} --yes --engine rust --json\n"
    os.write(master, command.encode())
    first = artifact / "entry-49999"
    deadline = time.monotonic() + 30
    while first.exists():
        drain()
        if shell_dead() or time.monotonic() > deadline:
            raise RuntimeError("apply did not reach deletion before suspension")
        time.sleep(0.001)
    os.write(master, b"\x1a")
    deadline = time.monotonic() + 0.1
    while time.monotonic() < deadline:
        drain()
        time.sleep(0.01)
    frozen = count(artifact)
    if frozen == 0:
        raise RuntimeError("deletion finished before Ctrl+Z; injection did not cover a live apply")
    deadline = time.monotonic() + 0.45
    while time.monotonic() < deadline:
        drain()
        time.sleep(0.02)
    still_frozen = count(artifact)
    if still_frozen != frozen:
        raise RuntimeError(f"deletion continued while the consenting host was stopped ({frozen}->{still_frozen})")
    fg_at = len(output)
    os.write(master, b"fg\n")
    deadline = time.monotonic() + 20
    completed = False
    while time.monotonic() < deadline:
        drain()
        if b"SWEEPTEST>" in output[fg_at:]:
            completed = True
            break
        time.sleep(0.02)
    if not completed:
        raise RuntimeError("host or engine remained frozen after fg")
    status_at = len(output)
    os.write(master, b"echo __STATUS__$?\n")
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        drain()
        if b"__STATUS__" in output[status_at:]:
            break
        time.sleep(0.02)
    if b"__STATUS__0" not in output[status_at:]:
        raise RuntimeError(f"apply failed after resume: {output[-3000:]!r}")
    if artifact.exists():
        raise RuntimeError("resumed apply did not complete deletion")
    journals = sorted((config / "journals").glob("*.jsonl"))
    if len(journals) != 1:
        raise RuntimeError(f"expected one journal, got {journals}")
    records = [json.loads(line) for line in journals[0].read_text().splitlines()]
    if records[-1].get("type") != "complete":
        raise RuntimeError(f"resumed apply did not commit its journal: {[r.get('type') for r in records]}")
    os.write(master, b"exit\n")
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and not shell_dead():
        time.sleep(0.02)
    print(f"ok: SIGTSTP froze deletion ({frozen} files stable), SIGCONT resumed, journal completed")
