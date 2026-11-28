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
        # Killing here is deterministic mid-apply: PAUSE_AFTER candidates
        # completed and the remaining candidates are still selected but unattempted.
        proc.kill()
        proc.wait(timeout=5)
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
            raise RuntimeError(f"{engine}: deletion continued after host death ({at_kill} -> {later} candidate artifacts)")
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

engines = ["rust", "js"] if options.engine == "both" else [options.engine]
for name in engines:
    run_one(name)
