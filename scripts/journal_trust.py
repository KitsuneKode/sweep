"""Schema-2 apply journal trust rule for the qualification harnesses.

Mirrors `recoverApplyJournal` in packages/core/src/apply-session.ts. A
terminal receipt is trusted only when:

- it is the one and only receipt, written for the journal's own session;
- the next and final record is the one `commit` naming that receipt (the
  writer appends it only after the receipt's fsync succeeded); and
- the apply lock is gone (the owner releases it only after the commit is
  durable; a journal the lock still references is never complete).

A receipt without its commit is provisional, never a trusted outcome.
"""
import json
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def read_records(journal: Path) -> list:
    return [json.loads(line) for line in journal.read_text().splitlines() if line]


def committed(records: list, config: Path) -> bool:
    """True only for a committed, released schema-2 journal."""
    if len(records) < 2 or (config / "apply.lock").exists():
        return False
    header, receipt, commit = records[0], records[-2], records[-1]
    session = header.get("sessionId")
    return (
        header.get("type") == "journal"
        and header.get("schema") == 2
        and isinstance(session, str)
        and receipt.get("type") == "receipt"
        and receipt.get("schema") == 2
        and receipt.get("sessionId") == session
        and isinstance(receipt.get("receiptId"), str)
        and isinstance(receipt.get("stopped"), bool)
        and commit == {"type": "commit", "sessionId": session, "receiptId": receipt["receiptId"]}
        and sum(1 for record in records if record.get("type") == "receipt") == 1
        and sum(1 for record in records if record.get("type") == "commit") == 1
        and all(record.get("sessionId") == session for record in records)
    )


def recover_committed(bun: str, journal: Path, env: dict) -> dict:
    """Read-only `sweep recover --json` must certify the committed journal.

    Exit 0 is the product's own rule: a committed receipt, a released lock and
    no outcome of unknown durability. Anything else raises.
    """
    proc = subprocess.run(
        [bun, str(REPO / "apps/cli/dist/sweep.js"), "recover", "--json", "--journal", str(journal)],
        cwd=REPO, env=env, capture_output=True, text=True, timeout=60,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"recover exited {proc.returncode}: {proc.stdout[-2000:]} {proc.stderr[-2000:]}")
    report = json.loads(proc.stdout)
    if report.get("complete") is not True or report.get("receipt") != "committed" or report.get("uncertain") != 0:
        raise RuntimeError(f"recover did not certify the committed journal: {report}")
    return report
