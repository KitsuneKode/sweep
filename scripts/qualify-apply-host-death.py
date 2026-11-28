#!/usr/bin/env python3
"""Fault injection: forced host death must stop apply and leave an honest journal.

The apply is paused deterministically after a fixed number of candidate
completions by qualification-only hooks. Those hooks are compiled into copied
test artifacts: the packaged CLI defines the hook away, and the native engine
hook is behind a Cargo feature that packaged builds never enable.

Creates every destructive fixture in a fresh temporary tree. POSIX uses /var/tmp
by default so qualification never touches a real project or /tmp fixture.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--engine", choices=["rust", "js", "both"], default="both")
parser.add_argument("--files", type=int, default=2048)
parser.add_argument("--candidates", type=int, default=64)
options = parser.parse_args()

if options.files < options.candidates:
    raise SystemExit("--files must be at least --candidates")
if options.candidates <= 4:
    raise SystemExit("--candidates must be greater than the deterministic pause point")

bun = shutil.which("bun")
cargo = shutil.which("cargo")
if not bun or not cargo:
    raise SystemExit("bun and cargo are required")
cli = REPO / "apps/cli/dist/sweep.js"
if not cli.exists():
    raise SystemExit("apps/cli/dist/sweep.js is required; run the workspace build first")
engine_name = "sweep-engine.exe" if os.name == "nt" else "sweep-engine"
release_engine = REPO / "target/release" / engine_name
if not release_engine.exists():
    raise SystemExit("target/release/sweep-engine is required; build the native engine first")

# Build qualification artifacts beside, never over, the release-shaped outputs.
fault_root = REPO / "target/apply-fault-injection"
fault_cli_dir = fault_root / "cli"
fault_cli = fault_cli_dir / "sweep.js"
fault_target = fault_root / "cargo"
fault_engine = fault_target / "release" / engine_name
subprocess.run(
    [bun, "scripts/build-apply-fault-cli.ts", str(fault_cli_dir)],
    cwd=REPO,
    check=True,
)
subprocess.run(
    [
        cargo,
        "build",
        "--release",
        "-p",
        "sweep-engine-cli",
        "--locked",
        "--features",
        "fault-injection",
        "--target-dir",
        str(fault_target),
    ],
    cwd=REPO,
    check=True,
)

hook_names = [b"SWEEP_TEST_PAUSE_AFTER_DELETED", b"SWEEP_TEST_PAUSE_MS"]
release_js_artifacts = [cli, cli.with_name("sweep-lib.js")]
for artifact in release_js_artifacts:
    if artifact.exists() and any(name in artifact.read_bytes() for name in hook_names):
        raise SystemExit(f"release JS artifact unexpectedly contains the apply fault hook: {artifact}")
if any(name in release_engine.read_bytes() for name in hook_names):
    raise SystemExit("release engine artifact unexpectedly contains the apply fault hook")
if not all(name in fault_cli.read_bytes() for name in hook_names):
    raise SystemExit("qualification CLI does not contain the compiled apply fault hook")
if not all(name in fault_engine.read_bytes() for name in hook_names):
    raise SystemExit("qualification engine does not contain the compiled apply fault hook")

base = Path(os.environ.get("SWEEP_TEST_TMP", "/var/tmp" if os.name != "nt" and Path("/var/tmp").is_dir() else tempfile.gettempdir()))
base.mkdir(parents=True, exist_ok=True)

PAUSE_AFTER = 4
PAUSE_MS = 5000
RELEASE_TREE_FILES = 50_000

def make_fixture(root: Path) -> list[Path]:
    artifacts: list[Path] = []
    base_files, extra = divmod(options.files, options.candidates)
    for candidate_index in range(options.candidates):
        artifact = root / f"project-{candidate_index:03d}/node_modules"
        artifact.mkdir(parents=True)
        count = base_files + (1 if candidate_index < extra else 0)
        for index in range(count):
            (artifact / f"entry-{index:05d}").write_bytes(b"x")
        artifacts.append(artifact)
    return artifacts

def remaining_candidates(artifacts: list[Path]) -> int:
    return sum(1 for artifact in artifacts if artifact.exists())

def candidate_states(artifacts: list[Path]) -> dict[Path, frozenset[str] | None]:
    states: dict[Path, frozenset[str] | None] = {}
    for artifact in artifacts:
        try:
            states[artifact] = frozenset(entry.name for entry in artifact.iterdir())
        except FileNotFoundError:
            states[artifact] = None
    return states

def describe_state_difference(
    before: dict[Path, frozenset[str] | None],
    after: dict[Path, frozenset[str] | None],
    limit: int = 12,
) -> str:
    differences: list[str] = []
    for artifact in sorted(before):
        old = before[artifact]
        new = after.get(artifact)
        if old == new:
            continue
        if old is None:
            differences.append(f"{artifact}: candidate root reappeared")
        elif new is None:
            differences.append(f"{artifact}: candidate root removed")
        else:
            removed = sorted(old - new)
            added = sorted(new - old)
            parts = []
            if removed:
                parts.append("removed entries " + ",".join(removed[:4]) + ("..." if len(removed) > 4 else ""))
            if added:
                parts.append("added entries " + ",".join(added[:4]) + ("..." if len(added) > 4 else ""))
            differences.append(f"{artifact}: {'; '.join(parts)}")
        if len(differences) >= limit:
            break
    if not differences:
        return "no candidate-content difference"
    suffix = "" if len(differences) < limit else "; ..."
    return "; ".join(differences) + suffix

def posix_process_rows() -> list[tuple[int, int, str]]:
    output = subprocess.check_output(
        ["ps", "-eo", "pid=,ppid=,comm="],
        text=True,
    )
    rows: list[tuple[int, int, str]] = []
    for line in output.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) != 3:
            continue
        try:
            rows.append((int(parts[0]), int(parts[1]), parts[2]))
        except ValueError:
            continue
    return rows

def windows_process_rows() -> list[tuple[int, int, str]]:
    import ctypes
    from ctypes import wintypes

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", ctypes.c_wchar * 260),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32NextW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)
    invalid = ctypes.c_void_p(-1).value
    if snapshot in (None, invalid):
        raise RuntimeError(f"cannot snapshot Windows processes: error {ctypes.get_last_error()}")
    rows: list[tuple[int, int, str]] = []
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if not kernel32.Process32FirstW(snapshot, ctypes.byref(entry)):
            raise RuntimeError(f"cannot read Windows process snapshot: error {ctypes.get_last_error()}")
        while True:
            rows.append((int(entry.th32ProcessID), int(entry.th32ParentProcessID), entry.szExeFile))
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            if not kernel32.Process32NextW(snapshot, ctypes.byref(entry)):
                break
    finally:
        kernel32.CloseHandle(snapshot)
    return rows

def process_rows() -> list[tuple[int, int, str]]:
    if os.name == "nt":
        return windows_process_rows()
    return posix_process_rows()

def process_image_base(name: str) -> str:
    return name.replace("\\", "/").rsplit("/", 1)[-1].lower()

def is_sweep_engine(name: str) -> bool:
    return process_image_base(name) in {"sweep-engine", "sweep-engine.exe"}

def is_bun_host(name: str) -> bool:
    return process_image_base(name) in {"bun", "bun.exe"}

def descendant_pids(host_pid: int, rows: list[tuple[int, int, str]]) -> set[int]:
    children: dict[int, list[int]] = {}
    for child, parent, _name in rows:
        children.setdefault(parent, []).append(child)
    descendants: set[int] = set()
    stack = [host_pid]
    while stack:
        parent = stack.pop()
        for child in children.get(parent, []):
            if child in descendants:
                continue
            descendants.add(child)
            stack.append(child)
    return descendants

def destructive_engine_rows(host_pid: int) -> list[tuple[int, int, str]]:
    rows = process_rows()
    descendants = descendant_pids(host_pid, rows)
    engines = [
        row
        for row in rows
        if row[0] in descendants and is_sweep_engine(row[2])
    ]
    if os.name != "nt":
        return engines
    # Windows has supervisor and worker processes with the same image name.
    # The destructive worker is the leaf engine in that two-process chain.
    engine_parent_ids = {
        parent
        for _pid, parent, name in rows
        if is_sweep_engine(name)
    }
    leaves = [row for row in engines if row[0] not in engine_parent_ids]
    return leaves or engines

def js_deletion_rows(host_pid: int) -> list[tuple[int, int, str]]:
    rows = process_rows()
    descendants = descendant_pids(host_pid, rows)
    host = [row for row in rows if row[0] == host_pid]
    if host and is_bun_host(host[0][2]):
        # The CLI runs inside this Bun process. Any additional Bun descendant is
        # unexpected at the deterministic pause, but recording it too is safer
        # than overlooking a launcher-shaped process tree.
        return host + [
            row for row in rows if row[0] in descendants and is_bun_host(row[2])
        ]
    return [row for row in rows if row[0] in descendants and is_bun_host(row[2])]

def wait_for_js_deletion_process(host_pid: int, label: str, timeout: float = 10) -> list[tuple[int, int, str]]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = js_deletion_rows(host_pid)
        if rows:
            return rows
        time.sleep(0.01)
    raise RuntimeError(f"{label}: bun process performing in-process JS deletion was not observable")

def wait_for_destructive_engine(host_pid: int, label: str, timeout: float = 10) -> list[tuple[int, int, str]]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = destructive_engine_rows(host_pid)
        if rows:
            return rows
        time.sleep(0.01)
    raise RuntimeError(f"{label}: native destructive engine process was not observable")

def windows_process_alive(pid: int) -> bool:
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    process = kernel32.OpenProcess(0x00101000, False, pid)
    if not process:
        return False
    try:
        # WAIT_OBJECT_0 means the process object is signaled (exited). Any
        # timeout or unexpected wait result is conservatively treated as alive.
        return kernel32.WaitForSingleObject(process, 0) != 0
    finally:
        kernel32.CloseHandle(process)

def process_alive(pid: int) -> bool:
    if os.name == "nt":
        return windows_process_alive(pid)
    result = subprocess.run(
        ["ps", "-o", "stat=", "-p", str(pid)],
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    states = [line.strip() for line in result.stdout.splitlines() if line.strip()]
    if not states:
        return False
    state = states[-1]
    return state.upper() != "STAT" and not state.startswith("Z")

def require_processes_exited(rows: list[tuple[int, int, str]], label: str, timeout: float = 3) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        alive = [pid for pid, _parent, _name in rows if process_alive(pid)]
        if not alive:
            return
        time.sleep(0.02)
    alive = [pid for pid, _parent, _name in rows if process_alive(pid)]
    raise RuntimeError(f"{label}: destructive native engine survived forced host death: {alive} from {rows}")

def entry_count(path: Path) -> int:
    try:
        with os.scandir(path) as entries:
            return sum(1 for _entry in entries)
    except FileNotFoundError:
        return 0

def run_one(engine: str) -> None:
    with tempfile.TemporaryDirectory(prefix=f"sweep-host-death-{engine}-", dir=base) as owned:
        root = Path(owned)
        artifacts = make_fixture(root)
        initial = remaining_candidates(artifacts)
        config = root / "config"
        env = {
            **os.environ,
            "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"),
            "XDG_CONFIG_HOME": str(config),
            "SWEEP_CONFIG_DIR": str(config),
            "SWEEP_ENGINE_PATH": str(fault_engine),
            "SWEEP_TEST_PAUSE_AFTER_DELETED": str(PAUSE_AFTER),
            "SWEEP_TEST_PAUSE_MS": str(PAUSE_MS),
        }
        (root / "home").mkdir()
        (root / "tmp").mkdir()
        proc = subprocess.Popen(
            [bun, str(fault_cli), "clean", str(root), "--yes", "--engine", engine, "--json"],
            cwd=REPO,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        started = time.monotonic()
        while initial - remaining_candidates(artifacts) < PAUSE_AFTER:
            if proc.poll() is not None:
                out, err = proc.communicate(timeout=1)
                raise RuntimeError(f"{engine}: host exited before the deterministic apply pause: rc={proc.returncode}\n{out.decode(errors='replace')}\n{err.decode(errors='replace')}")
            if time.monotonic() - started > 60:
                proc.kill()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
                raise RuntimeError(f"{engine}: deterministic apply pause was not reached within 60s")
            time.sleep(0.002)

        # The engine/host is now inside the test-only pause. Snapshot candidate
        # contents before killing: a surviving process must not remove entries
        # from an existing candidate even if the candidate root itself remains.
        paused_state = candidate_states(artifacts)
        # Rust deletion belongs to a native child (the leaf worker inside the
        # Windows job). Recording and requiring that process to exit proves the
        # hard host-death stop rather than merely the cooperative cancel flag.
        # JS deletion runs inside the Bun host process; recording that process
        # (or a launcher-created Bun child) proves the deleting process is gone.
        engine_processes = (
            wait_for_destructive_engine(proc.pid, engine)
            if engine == "rust"
            else wait_for_js_deletion_process(proc.pid, engine)
        )
        # Killing here is deterministic mid-apply: PAUSE_AFTER candidates
        # completed and the remaining candidates are still selected but unattempted.
        proc.kill()
        proc.wait(timeout=5)
        if engine_processes:
            require_processes_exited(engine_processes, engine)
        at_kill = remaining_candidates(artifacts)
        if at_kill == 0:
            raise RuntimeError(f"{engine}: deletion completed before forced host death; qualification did not inject mid-apply")
        if at_kill == initial:
            raise RuntimeError(f"{engine}: forced host death happened before deletion started")
        time.sleep(PAUSE_MS / 1000 + 1.5)
        later = remaining_candidates(artifacts)
        later_state = candidate_states(artifacts)
        # Rust deletion is a child process and pauses between whole candidates,
        # so even its entries must be unchanged after the host dies. JS deletion
        # runs in the killed host process itself: filesystem operations already
        # issued by its worker pool may complete after process death, especially
        # in Windows delete-pending state, but no surviving JS engine can admit
        # new work. For JS the root-count stability and incomplete journal are
        # the meaningful post-kill assertions.
        if later != at_kill or (engine == "rust" and later_state != paused_state):
            difference = describe_state_difference(paused_state, later_state)
            raise RuntimeError(
                f"{engine}: deletion continued after host death ({at_kill} -> {later} candidate artifacts); {difference}"
            )
        journals = sorted((config / "journals").glob("*.jsonl"))
        if len(journals) != 1:
            raise RuntimeError(f"{engine}: expected one journal, got {journals}")
        records = [json.loads(line) for line in journals[0].read_text().splitlines()]
        types = [record.get("type") for record in records]
        if "armed" not in types or "complete" in types or "outcome" in types:
            raise RuntimeError(f"{engine}: killed host journal is not an armed incomplete intent: {types}")
        recover = subprocess.run(
            [bun, str(fault_cli), "recover", "--journal", str(journals[0]), "--json"],
            cwd=REPO,
            env={key: value for key, value in env.items() if not key.startswith("SWEEP_TEST_PAUSE")},
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=10,
        )
        try:
            report = json.loads(recover.stdout)
        except Exception as error:
            raise RuntimeError(f"{engine}: recover did not emit JSON: rc={recover.returncode} stdout={recover.stdout!r} stderr={recover.stderr!r}") from error
        if report.get("complete") is not False or report.get("armed") is not True:
            raise RuntimeError(f"{engine}: recover misreported interrupted journal: {report}")
        journaled_ids = [record.get("candidateId") for record in records if record.get("type") == "candidate"]
        recovered = report.get("candidates", [])
        recovered_ids = [candidate.get("candidateId") for candidate in recovered]
        if len(recovered_ids) != len(set(recovered_ids)) or sorted(recovered_ids) != sorted(journaled_ids):
            raise RuntimeError(
                f"{engine}: recovery must report every armed candidate exactly once "
                f"(journal={len(journaled_ids)}, recovered={len(recovered_ids)})"
            )
        statuses = {candidate.get("status") for candidate in recovered}
        if len(statuses) != 1 or statuses != {"unknown"}:
            raise RuntimeError(f"{engine}: interrupted candidates must be unknown, got {statuses}")
        owner = json.loads((config / "apply.lock/owner.json").read_text())
        if owner.get("pid") != proc.pid or owner.get("journalPath") != str(journals[0]):
            raise RuntimeError(f"{engine}: lock owner does not identify the killed host and journal")
        active = report.get("activeSession", {})
        if os.name != "nt" and active.get("processStatus") != "not_found":
            raise RuntimeError(f"{engine}: recover did not observe dead lock owner: {active}")
        print(f"ok: {engine} host kill stopped deletion ({at_kill}->{later} candidate artifacts), journal unknown, lock owner diagnosable")

def run_release_tree_case() -> None:
    """Kill the production-shaped host during one large release-engine tree."""
    with tempfile.TemporaryDirectory(prefix="sweep-host-death-release-", dir=base) as owned:
        root = Path(owned)
        artifact = root / "project-release/node_modules"
        artifact.mkdir(parents=True)
        for index in range(RELEASE_TREE_FILES):
            (artifact / f"entry-{index:05d}").write_bytes(b"x")
        initial_count = entry_count(artifact)
        if initial_count != RELEASE_TREE_FILES:
            raise RuntimeError(f"release fixture count mismatch: {initial_count}")
        initial_mtime = artifact.stat().st_mtime_ns

        config = root / "config"
        env = {
            **os.environ,
            "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"),
            "XDG_CONFIG_HOME": str(config),
            "SWEEP_CONFIG_DIR": str(config),
            "SWEEP_ENGINE_PATH": str(release_engine),
        }
        env.pop("SWEEP_TEST_PAUSE_AFTER_DELETED", None)
        env.pop("SWEEP_TEST_PAUSE_MS", None)
        (root / "home").mkdir()
        (root / "tmp").mkdir()
        proc = subprocess.Popen(
            [bun, str(cli), "clean", str(root), "--yes", "--engine", "rust", "--json"],
            cwd=REPO,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        label = "release single-tree host death"
        try:
            # Discover the destructive child before deletion begins. On Windows
            # this is the leaf worker inside the kill-on-close job.
            engine_processes = wait_for_destructive_engine(proc.pid, label)
            started = time.monotonic()
            last_count_probe = 0.0
            deletion_started = False
            while time.monotonic() - started < 30:
                if proc.poll() is not None:
                    out, err = proc.communicate(timeout=1)
                    raise RuntimeError(
                        "release host exited before the single-tree injection: "
                        f"rc={proc.returncode}\n{out.decode(errors='replace')}\n{err.decode(errors='replace')}"
                    )
                try:
                    current_mtime = artifact.stat().st_mtime_ns
                except FileNotFoundError as error:
                    raise RuntimeError("release candidate root disappeared before the host could be killed") from error
                if current_mtime != initial_mtime:
                    deletion_started = True
                    break
                # Directory mtimes are the cheap fast path. Count probes are the
                # portable fallback for filesystems with coarse or delayed timestamps.
                now = time.monotonic()
                if now - last_count_probe >= 0.005:
                    last_count_probe = now
                    if entry_count(artifact) != initial_count:
                        deletion_started = True
                        break
                time.sleep(0.0005)
            if not deletion_started:
                raise RuntimeError("release single-tree deletion did not start within 30s")

            proc.kill()
            proc.wait(timeout=5)
            require_processes_exited(engine_processes, label)

            # Once the destructive process is gone, the current tree must be frozen.
            # Requiring a partial count also proves the kill landed inside this tree,
            # not before removal started or after remove_dir_all had finished.
            time.sleep(0.2)
            frozen = entry_count(artifact)
            time.sleep(0.5)
            later = entry_count(artifact)
            if later != frozen:
                raise RuntimeError(f"release single-tree deletion continued after host death ({frozen}->{later})")
            if not 0 < later < initial_count:
                raise RuntimeError(
                    "release single-tree host death did not land inside removal "
                    f"({later} of {initial_count} entries remain)"
                )
            print(f"ok: release engine host kill froze one large directory at {later}/{initial_count} entries")
        finally:
            if proc.poll() is None:
                proc.kill()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass

engines = ["rust", "js"] if options.engine == "both" else [options.engine]
for name in engines:
    run_one(name)
run_release_tree_case()
