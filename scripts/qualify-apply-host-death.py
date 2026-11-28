#!/usr/bin/env python3
"""Fault injection: forced host death must stop apply and leave an honest journal.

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
parser.add_argument("--files", type=int, default=50000)
options = parser.parse_args()

bun = shutil.which("bun")
if not bun:
    raise SystemExit("bun is required")
cli = REPO / "apps/cli/dist/sweep.js"
if not cli.exists():
    raise SystemExit("apps/cli/dist/sweep.js is required; run the workspace build first")
engine_binary = REPO / "target/release" / ("sweep-engine.exe" if os.name == "nt" else "sweep-engine")
if not engine_binary.exists():
    raise SystemExit("target/release/sweep-engine is required; build the native engine first")

base = Path(os.environ.get("SWEEP_TEST_TMP", "/var/tmp" if os.name != "nt" and Path("/var/tmp").is_dir() else tempfile.gettempdir()))
base.mkdir(parents=True, exist_ok=True)

def file_count(path: Path) -> int:
    try:
        return sum(1 for _ in path.iterdir())
    except FileNotFoundError:
        return 0

def run_one(engine: str) -> None:
    with tempfile.TemporaryDirectory(prefix=f"sweep-host-death-{engine}-", dir=base) as owned:
        root = Path(owned)
        artifact = root / "alpha/node_modules"
        artifact.mkdir(parents=True)
        for index in range(options.files):
            (artifact / f"entry-{index:05d}").write_bytes(b"x")
        config = root / "config"
        env = {
            **os.environ,
            "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"),
            "XDG_CONFIG_HOME": str(config),
            "SWEEP_CONFIG_DIR": str(config),
            "SWEEP_ENGINE_PATH": str(engine_binary),
        }
        (root / "home").mkdir()
        (root / "tmp").mkdir()
        proc = subprocess.Popen(
            [bun, str(cli), "clean", str(root), "--yes", "--engine", engine, "--json"],
            cwd=REPO,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        started = time.monotonic()
        first = artifact / f"entry-{options.files - 1:05d}"
        while first.exists():
            if proc.poll() is not None:
                out, err = proc.communicate(timeout=1)
                raise RuntimeError(f"{engine}: host exited before deletion started: rc={proc.returncode}\n{out.decode(errors='replace')}\n{err.decode(errors='replace')}")
            if time.monotonic() - started > 30:
                proc.kill()
                raise RuntimeError(f"{engine}: deletion did not start within 30s")
            time.sleep(0.002)
        proc.kill()
        proc.wait(timeout=5)
        at_kill = file_count(artifact)
        if at_kill == 0:
            raise RuntimeError(f"{engine}: deletion completed before forced host death; qualification did not inject mid-apply")
        time.sleep(0.75)
        later = file_count(artifact)
        if later < at_kill and at_kill - later > 200:
            raise RuntimeError(f"{engine}: deletion continued after host death ({at_kill} -> {later})")
        journals = sorted((config / "journals").glob("*.jsonl"))
        if len(journals) != 1:
            raise RuntimeError(f"{engine}: expected one journal, got {journals}")
        records = [json.loads(line) for line in journals[0].read_text().splitlines()]
        types = [record.get("type") for record in records]
        if "armed" not in types or "complete" in types or "outcome" in types:
            raise RuntimeError(f"{engine}: killed host journal is not an armed incomplete intent: {types}")
        recover = subprocess.run(
            [bun, str(cli), "recover", "--journal", str(journals[0]), "--json"],
            cwd=REPO,
            env=env,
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
        statuses = {candidate.get("status") for candidate in report.get("candidates", [])}
        if statuses != {"unknown"}:
            raise RuntimeError(f"{engine}: interrupted candidates must be unknown, got {statuses}")
        owner = json.loads((config / "apply.lock/owner.json").read_text())
        if owner.get("pid") != proc.pid or owner.get("journalPath") != str(journals[0]):
            raise RuntimeError(f"{engine}: lock owner does not identify the killed host and journal")
        active = report.get("activeSession", {})
        if os.name != "nt" and active.get("processStatus") != "not_found":
            raise RuntimeError(f"{engine}: recover did not observe dead lock owner: {active}")
        print(f"ok: {engine} host kill stopped deletion ({at_kill}->{later} files), journal unknown, lock owner diagnosable")

engines = ["rust", "js"] if options.engine == "both" else [options.engine]
for name in engines:
    run_one(name)
