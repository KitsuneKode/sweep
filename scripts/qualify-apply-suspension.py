#!/usr/bin/env python3
"""POSIX fault injection: Ctrl+Z/SIGTSTP suspends host and native apply together."""
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import shutil
import subprocess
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

CANDIDATE_COUNT = 8
FILES_PER_CANDIDATE = 8192

def process_rows() -> list[tuple[int, int, str, str]]:
    output = subprocess.check_output(
        ["ps", "-eo", "pid=,ppid=,stat=,command="],
        text=True,
    )
    rows: list[tuple[int, int, str, str]] = []
    for line in output.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) != 4:
            continue
        try:
            rows.append((int(parts[0]), int(parts[1]), parts[2], parts[3]))
        except ValueError:
            continue
    return rows

def descendant_rows(root_pid: int) -> list[tuple[int, int, str, str]]:
    rows = process_rows()
    children: dict[int, list[int]] = {}
    for child, parent, _stat, _command in rows:
        children.setdefault(parent, []).append(child)
    descendants: set[int] = set()
    stack = [root_pid]
    while stack:
        parent = stack.pop()
        for child in children.get(parent, []):
            if child in descendants:
                continue
            descendants.add(child)
            stack.append(child)
    return [row for row in rows if row[0] in descendants]

def engine_rows(shell_pid: int) -> list[tuple[int, int, str, str]]:
    return [
        row
        for row in descendant_rows(shell_pid)
        if "sweep-engine" in row[3] and "apply" in row[3]
    ]

with tempfile.TemporaryDirectory(prefix="sweep-apply-suspend-", dir=base) as owned:
    root = Path(owned)
    artifacts: list[Path] = []
    for candidate in range(CANDIDATE_COUNT):
        artifact = root / f"project-{candidate:02d}/node_modules"
        artifact.mkdir(parents=True)
        for index in range(FILES_PER_CANDIDATE):
            (artifact / f"entry-{index:05d}").write_bytes(b"x")
        artifacts.append(artifact)

    def remaining_roots() -> int:
        return sum(1 for artifact in artifacts if artifact.exists())

    def count_files() -> int:
        total = 0
        for artifact in artifacts:
            try:
                total += sum(1 for _ in artifact.iterdir())
            except FileNotFoundError:
                pass
        return total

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
    # foreground job of an interactive Bash shell so the session is not orphaned;
    # otherwise Linux correctly discards terminal stop signals. The shell stays
    # in a separate process group and later receives `fg`, exactly like a user.
    shell = shutil.which("bash")
    if not shell:
        raise SystemExit("bash is required for the job-control qualification")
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
    command = shlex.join([
        bun,
        str(cli),
        "clean",
        str(root),
        "--yes",
        "--engine",
        "rust",
        "--json",
    ]) + "\n"
    os.write(master, command.encode())
    initial_roots = remaining_roots()
    deadline = time.monotonic() + 30
    while remaining_roots() == initial_roots:
        drain()
        if shell_dead() or time.monotonic() > deadline:
            raise RuntimeError("apply did not reach deletion before suspension")
        time.sleep(0.001)
    os.write(master, b"\x1a")

    stopped_engines: list[tuple[int, int, str, str]] = []
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        drain()
        stopped_engines = engine_rows(pid)
        if stopped_engines and all(row[2].startswith("T") for row in stopped_engines):
            break
        time.sleep(0.02)
    else:
        raise RuntimeError(f"native engine did not enter stopped state after Ctrl+Z: {stopped_engines}")

    frozen = count_files()
    if frozen == 0:
        raise RuntimeError("deletion finished before Ctrl+Z; injection did not cover a live apply")
    deadline = time.monotonic() + 0.45
    while time.monotonic() < deadline:
        drain()
        time.sleep(0.02)
    still_frozen = count_files()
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
    status_match = None
    while time.monotonic() < deadline:
        drain()
        status_text = output[status_at:].decode(errors="replace")
        normalized_status = re.sub(r"\x1b\[\?2004[hl]", "", status_text)
        normalized_status = normalized_status.replace("\r\n", "\n").replace("\r", "\n")
        status_match = re.search(r"^__STATUS__(\d+)$", normalized_status, re.MULTILINE)
        if status_match:
            break
        time.sleep(0.02)
    if status_match is None or status_match.group(1) != "0":
        raise RuntimeError(f"apply failed after resume: {output[-3000:]!r}")
    if any(artifact.exists() for artifact in artifacts):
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
    print(f"ok: SIGTSTP stopped the native engine and froze deletion ({frozen} files stable), SIGCONT resumed, journal completed")
