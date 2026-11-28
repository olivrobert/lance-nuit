#!/usr/bin/env python3
"""Reads a night run directory: how the run ended, what it cost, what came back.

    night_report.py bundle <pulled-file> <dest> <vm-project-root>
    night_report.py logs <run-dir> <archive>
    night_report.py classify <run-dir> <failed-phase> <vm-result> <exit-status> <interrupted>
    night_report.py status <runs-dir> [<run-id>]
    night_report.py live <run-dir>

`bundle` checks a runs bundle pulled from the VM (`lancenuit export-runs`) and
moves it to <dest>, or refuses it (exit 1) and leaves <dest> as it was. `logs`
unpacks the VM's `.lance-nuit/work-items/` archive into the run directory.
`classify` settles a finished run into `result.json` (passed, failed or cut) and
prints its state. `status` prints one line per run, or the detail of one run.
`live` writes `live.json`: where the night and each of its tickets stand (format
in LIVE.md). Every bundle and log came back from the VM: it is parsed, never
executed, and a malformed file reads as absent.
"""

from __future__ import annotations

import json
import os
import posixpath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

MAX_RECORD_BYTES = 4 * 1024 * 1024
MAX_BUNDLE_BYTES = 32 * 1024 * 1024
BUNDLE_FORMAT = "lance-nuit.runs-bundle"
FETCHED_BUNDLE = Path(".lance-nuit/runs-bundle.json")
LIVE_BUNDLE = Path("live-bundle.json")
LOGS_DIR = Path(".lance-nuit/work-items")
MAX_TEXT = 2000
LIVE_FORMAT = "night-live/1"
NIGHT_PHASES = ("vm", "secrets", "boot", "code", "broker", "prepare", "run")
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def read_json(path: Path) -> object:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_RECORD_BYTES:
        return None
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


class Refused(ValueError):
    pass


def strict_json(raw: bytes) -> object:
    def unique(pairs: list) -> dict:
        keys = [key for key, _ in pairs]
        if len(set(keys)) != len(keys):
            raise Refused("duplicate key")
        return dict(pairs)

    def no_constant(name: str):
        raise Refused(f"{name} is not JSON")

    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique, parse_constant=no_constant)


def optional_text(value: object) -> bool:
    return value is None or isinstance(value, str)


def under(path: object, root: str) -> bool:
    return (isinstance(path, str) and posixpath.isabs(path) and posixpath.normpath(path) == path
            and path.startswith(root.rstrip("/") + "/"))


def checked_run(run: object, vm_root: str | None) -> dict:
    if not isinstance(run, dict):
        raise Refused("run is not an object")
    run_id, state, metrics, events = run.get("runId"), run.get("state"), run.get("metrics"), run.get("events")
    if not isinstance(run_id, str) or not SAFE_NAME.match(run_id):
        raise Refused("run without a plain runId")
    if not (isinstance(state, dict) and isinstance(metrics, dict) and isinstance(events, list)
            and isinstance(run.get("projectRoot"), str) and isinstance(run.get("projectName"), str)
            and isinstance(run.get("historyOnly"), bool) and isinstance(run.get("isLatest"), bool)
            and all(optional_text(run.get(key)) for key in ("logDir", "origin", "branch", "commitSha"))
            and (run.get("closure") is None or isinstance(run.get("closure"), dict))
            and all(isinstance(event, dict) and type(event.get("seq")) is int and isinstance(event.get("event"), dict)
                    for event in events)):
        raise Refused(f"run {run_id} lacks an expected field")
    if state.get("runId", run_id) != run_id:
        raise Refused(f"run {run_id} carries the state of another run")
    if vm_root is not None:
        if run["projectRoot"] != vm_root:
            raise Refused(f"run {run_id} belongs to another project")
        # The host import remaps only paths under the VM's project: any other
        # log directory would land in the host database as a host path.
        if run.get("logDir") is not None and not under(run["logDir"], vm_root):
            run["logDir"] = None
    return run


def checked_scan(scan: object, vm_root: str | None) -> dict:
    if not (isinstance(scan, dict) and isinstance(scan.get("scanId"), str) and SAFE_NAME.match(scan["scanId"])
            and isinstance(scan.get("projectRoot"), str) and isinstance(scan.get("projectName"), str)
            and isinstance(scan.get("record"), dict)):
        raise Refused("scan lacks an expected field")
    if vm_root is not None and scan["projectRoot"] != vm_root:
        raise Refused(f"scan {scan['scanId']} belongs to another project")
    return scan


def checked_bundle(data: object, vm_root: str | None = None) -> dict:
    if not isinstance(data, dict) or data.get("format") != BUNDLE_FORMAT or data.get("version") != 1:
        raise Refused(f"not a {BUNDLE_FORMAT} v1")
    runs, scans = data.get("runs"), data.get("scans")
    if not isinstance(runs, list) or not isinstance(scans, list) or not isinstance(data.get("exportedAt"), str):
        raise Refused("runs, scans or exportedAt missing")
    data["runs"] = [checked_run(run, vm_root) for run in runs]
    data["scans"] = [checked_scan(scan, vm_root) for scan in scans]
    if len({run["runId"] for run in data["runs"]}) != len(data["runs"]):
        raise Refused("a run appears twice")
    return data


def read_untrusted(path: Path, limit: int) -> bytes:
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as error:
        raise Refused(f"cannot open {path.name}: {error.strerror}")
    with os.fdopen(descriptor, "rb") as reader:
        if not stat.S_ISREG(os.fstat(reader.fileno()).st_mode):
            raise Refused(f"{path.name} is not a regular file")
        raw = reader.read(limit + 1)
    if len(raw) > limit:
        raise Refused(f"{path.name} exceeds {limit} bytes")
    return raw


def load_bundle(path: Path, vm_root: str | None = None) -> dict:
    try:
        return checked_bundle(strict_json(read_untrusted(path, MAX_BUNDLE_BYTES)), vm_root)
    except (OSError, UnicodeDecodeError, RecursionError, ValueError) as error:
        raise Refused(str(error)) from error


def read_bundle(path: Path) -> dict | None:
    try:
        return load_bundle(path)
    except Refused:
        return None


def accept_bundle(pulled: Path, dest: Path, vm_root: str) -> str | None:
    """Moves a checked bundle to `dest`; on refusal, says why and keeps the previous one."""
    try:
        bundle = load_bundle(pulled, vm_root)
    except Refused as error:
        return str(error)
    finally:
        pulled.unlink(missing_ok=True)
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    part.write_text(json.dumps(bundle, ensure_ascii=False) + "\n")
    os.replace(part, dest)
    return None


def unpack_logs(run_dir: Path, archive: Path) -> bool:
    """Swaps the run's logs for those of the archive, which may hold nothing else."""
    part = run_dir / "logs.part"
    shutil.rmtree(part, ignore_errors=True)
    part.mkdir()
    try:
        with tarfile.open(archive) as tar:
            for member in tar.getmembers():
                parts = PurePosixPath(member.name).parts
                if parts[:2] != LOGS_DIR.parts or ".." in parts or not (member.isfile() or member.isdir()):
                    raise tarfile.TarError(f"refused member {member.name[:80]!r}")
            tar.extractall(part, filter="data")
    except (OSError, tarfile.TarError) as error:
        shutil.rmtree(part, ignore_errors=True)
        print(f"logs not unpacked: {error}", file=sys.stderr)
        return False
    target = run_dir / LOGS_DIR
    target.parent.mkdir(exist_ok=True)
    shutil.rmtree(target, ignore_errors=True)
    if (part / LOGS_DIR).is_dir():
        (part / LOGS_DIR).rename(target)
    shutil.rmtree(part, ignore_errors=True)
    return True


def scan_records(bundle: dict | None) -> list[dict]:
    """Scan records in the order they started: a resumed scan comes after the one it resumed."""
    scans = bundle["scans"] if bundle else []
    ordered = sorted(scans, key=lambda scan: (str(scan["record"].get("startedAt") or ""), scan["scanId"]))
    return [scan["record"] for scan in ordered]


def ticket_outcomes(records: list[dict]) -> dict[str, str]:
    """Latest word on each ticket the night touched, across resumed scans."""
    outcomes: dict[str, str] = {}
    for record in records:
        tickets = record.get("tickets")
        if not isinstance(tickets, dict):
            continue
        for ticket, entry in tickets.items():
            if not isinstance(entry, dict):
                continue
            if entry.get("state") == "done":
                outcomes[str(ticket)] = str(entry.get("outcome"))
            elif entry.get("state") == "running":
                outcomes[str(ticket)] = "interrupted"
    return outcomes


def cost_usd(bundle: dict | None) -> float | None:
    if bundle is None:
        return None
    # A nested run's spend is already folded into its parent's step.
    costs = [run["metrics"].get("costUsd") for run in bundle["runs"] if not run["state"].get("parentRunId")]
    return sum(float(cost) for cost in costs if number(cost) is not None)


def branches(run_dir: Path) -> list[str]:
    bundle = run_dir / "out.bundle"
    if bundle.is_symlink() or not bundle.is_file():
        return []
    listed = subprocess.run(["git", "bundle", "list-heads", str(bundle)],
                            capture_output=True, text=True, check=False)
    refs = [line.split()[-1] for line in listed.stdout.splitlines() if line.strip()]
    return [ref.removeprefix("refs/heads/") for ref in refs]


def classify(run_dir: Path, failed_phase: str, vm_result: str, exit_status: str, interrupted: str) -> tuple[str, str]:
    if interrupted == "1":
        return "cut", "the host unit was stopped (shutdown, reboot or systemctl stop)"
    if vm_result == "timeout":
        return "cut", "the run reached its time limit"
    if failed_phase:
        return "failed", f"phase {failed_phase} failed"
    if exit_status != "0":
        return "failed", f"the VM run exited {exit_status or 'without a status'} (run.log)"
    records = scan_records(read_bundle(run_dir / FETCHED_BUNDLE))
    if not records:
        return "failed", "no scan record came back"
    last = records[-1]
    if last.get("abort"):
        return "failed", f"scan aborted ({json.dumps(last['abort'])[:200]})"
    if not last.get("finishedAt"):
        return "failed", "the scan did not reach its report"
    outcomes = ticket_outcomes(records)
    unsettled = {ticket: outcome for ticket, outcome in outcomes.items() if outcome != "fixed"}
    if unsettled:
        return "failed", ", ".join(f"#{ticket} {outcome}" for ticket, outcome in sorted(unsettled.items()))
    if outcomes and not (run_dir / "phases" / "bundle-verified").is_file():
        return "failed", "fixed tickets but no verified bundle"
    return "passed", ", ".join(f"#{ticket} fixed" for ticket in sorted(outcomes)) or "queue empty"


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def mtime_iso(path: Path) -> str | None:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(timespec="seconds")
    except OSError:
        return None


def text(value: object, limit: int = MAX_TEXT) -> str | None:
    return value[:limit] if isinstance(value, str) else None


def number(value: object) -> float | int | None:
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def mapping(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def latest_source(run_dir: Path) -> Path | None:
    """The last word on the night: the fetch, or a later pull from the VM."""
    candidates = [path for path in (run_dir / FETCHED_BUNDLE, run_dir / LIVE_BUNDLE)
                  if path.is_file() and not path.is_symlink()]
    return max(candidates, key=lambda path: path.stat().st_mtime, default=None)


def scan_tickets(records: list[dict]) -> list[tuple[str, dict]]:
    """Each ticket the night found, in the order found, with the latest scan's word on it."""
    entries: dict[str, dict] = {}
    for record in records:
        discovered = record.get("discovered")
        for ticket in discovered if isinstance(discovered, list) else []:
            if isinstance(ticket, str):
                entries.setdefault(ticket, {"state": "pending"})
        for ticket, entry in mapping(record.get("tickets")).items():
            if isinstance(entry, dict):
                entries[str(ticket)] = entry
    return [(ticket, entry) for ticket, entry in entries.items() if SAFE_NAME.match(ticket)]


def run_states(bundle: dict | None) -> list[dict]:
    return [dict(run["state"], runId=run["runId"]) for run in bundle["runs"]] if bundle else []


def ticket_run(ticket: str, entry: dict, states: list[dict]) -> dict | None:
    """The root run of a ticket: named by the scan once done, the latest one touched since it started otherwise."""
    run_id = entry.get("runId")
    if isinstance(run_id, str):
        return next((state for state in states if state["runId"] == run_id), None)
    if entry.get("state") != "running":
        return None
    started = entry.get("startedAt") if isinstance(entry.get("startedAt"), str) else ""
    mine = [state for state in states
            if state.get("ticket") == ticket and state.get("rootRunId", state["runId"]) == state["runId"]
            and str(state.get("updatedAt", "")) >= started]
    return max(mine, key=lambda state: str(state.get("updatedAt", "")), default=None)


def last_attempt(step: dict):
    attempts = step.get("attempts")
    numbers = [entry.get("attempt") for entry in attempts if isinstance(entry, dict)] if isinstance(attempts, list) else []
    return max((n for n in numbers if isinstance(n, int) and not isinstance(n, bool)), default=None)


def step_view(step: dict, interrupted: bool = False) -> dict:
    control = mapping(step.get("control"))
    status = step.get("status")
    return {
        "id": text(step.get("id"), 128),
        "status": "aborted" if interrupted and status == "running" else text(status, 32),
        "attempt": number(last_attempt(step)),
        "startedAt": text(step.get("started_at"), 40),
        "finishedAt": text(step.get("finished_at"), 40),
        "durationMs": number(control.get("duration_ms")),
        "costUsd": number(control.get("total_cost_usd")),
    }


def parse_iso(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def run_cost(state: dict, steps: list) -> float | int | None:
    """`total_control` is only written when the run ends, and leaves out what a fork inherited."""
    inherited = number(state.get("inheritedSpendUsd"))
    costs = [number(mapping(step.get("control")).get("total_cost_usd")) for step in steps if isinstance(step, dict)]
    charged = [cost for cost in costs if cost is not None]
    if inherited is None and not charged:
        return None
    return (inherited or 0) + sum(charged)


def run_duration(state: dict, end: datetime | None) -> float | int | None:
    if state.get("status") == "RUNNING" and (created := parse_iso(state.get("createdAt"))) is not None and end:
        return max(0, round((end - created).total_seconds() * 1000))
    return number(mapping(state.get("total_control")).get("duration_ms"))


def run_view(state: dict, now: datetime | None = None, held: bool = True) -> dict:
    """`held` says a runner may still drive the run; a RUNNING run nobody holds died
    without a verdict, and reads as `lancenuit inspect` reads it: ABORTED, interrupted."""
    outcome = mapping(state.get("outcome"))
    stop = mapping(outcome.get("stop"))
    steps = state.get("steps") if isinstance(state.get("steps"), list) else []
    interrupted = state.get("status") == "RUNNING" and not held
    end = parse_iso(state.get("updatedAt")) if interrupted else now or datetime.now(timezone.utc)
    return {
        "runId": text(state.get("runId"), 128),
        "pipeline": text(state.get("name"), 128),
        "status": "ABORTED" if interrupted else text(state.get("status"), 32),
        "interrupted": interrupted,
        "updatedAt": text(state.get("updatedAt"), 40),
        "durationMs": run_duration(state, end),
        "costUsd": run_cost(state, steps),
        "outcome": {
            "phase": text(outcome.get("phase"), 128),
            "reason": text(outcome.get("reason")),
        } if state.get("status") == "FAIL" and outcome else None,
        "stoppedReason": text(state.get("stopped_reason")),
        "stop": {
            "subject": text(stop.get("subject"), 128),
            "kind": text(stop.get("kind"), 64),
            "detail": text(stop.get("detail")),
        } if stop else None,
        "steps": [step_view(step, interrupted) for step in steps[:200] if isinstance(step, dict) and isinstance(step.get("id"), str)],
    }


def night_phase(run_dir: Path) -> dict | None:
    path = run_dir / "phase"
    if path.is_symlink() or not path.is_file():
        return None
    name = path.read_text()[:64].strip()
    return {"name": name, "since": mtime_iso(path)} if name in NIGHT_PHASES else None


def live(run_dir: Path) -> dict:
    source = latest_source(run_dir)
    bundle = None if source is None else read_bundle(source)
    states = run_states(bundle)
    result = read_json(run_dir / "result.json")
    result = result if isinstance(result, dict) else None
    return {
        "format": LIVE_FORMAT,
        "night": run_dir.name,
        "writtenAt": iso_now(),
        "contactAt": None if source is None else mtime_iso(source),
        "phase": night_phase(run_dir),
        "phasesDone": [
            {"name": name, "at": text((run_dir / "phases" / name).read_text().strip(), 40)}
            for name in NIGHT_PHASES if (run_dir / "phases" / name).is_file()
        ],
        "result": None if result is None else {
            "state": text(result.get("state"), 16),
            "reason": text(result.get("reason")),
            "at": text(result.get("at"), 40),
        },
        "tickets": [
            {
                "ticket": ticket,
                "state": text(entry.get("state"), 32),
                "outcome": text(entry.get("outcome"), 64),
                "run": None if (state := ticket_run(ticket, entry, states)) is None
                else run_view(state, held=result is None and entry.get("state") == "running"),
            }
            for ticket, entry in scan_tickets(scan_records(bundle))
        ],
    }


def write_live(run_dir: Path) -> None:
    part = run_dir / "live.json.part"
    part.write_text(json.dumps(live(run_dir), ensure_ascii=False) + "\n")
    os.replace(part, run_dir / "live.json")


def host_unit_active(run_id: str) -> bool:
    return subprocess.run(["systemctl", "--user", "is-active", "--quiet", f"nuit-{run_id}"],
                          check=False).returncode == 0


def vm_state(run_id: str) -> str:
    queried = subprocess.run(["incus", "query", f"/1.0/instances/nuit-{run_id}"],
                             capture_output=True, text=True, check=False)
    try:
        return str(json.loads(queried.stdout)["status"]).lower() if queried.returncode == 0 else "-"
    except (ValueError, KeyError, TypeError):
        return "-"


def summary(run_dir: Path) -> dict:
    run_id = run_dir.name
    result = read_json(run_dir / "result.json")
    result = result if isinstance(result, dict) else {}
    markers = (run_dir / "phases").glob("*") if (run_dir / "phases").is_dir() else []
    phases = [path.name for path in sorted(markers, key=lambda path: path.stat().st_mtime)]
    if host_unit_active(run_id):
        phase = night_phase(run_dir)
        state = f"running ({phase['name'] if phase else 'starting'})"
    else:
        state = str(result.get("state") or "cut")
    bundle = read_bundle(run_dir / FETCHED_BUNDLE)
    cost = cost_usd(bundle)
    return {
        "run": run_id,
        "state": state,
        "reason": result.get("reason") or ("no result: the host unit died before settling" if state == "cut" else ""),
        "cost": "-" if cost is None else f"${cost:.2f}",
        "branches": branches(run_dir),
        "vm": vm_state(run_id),
        "tickets": ticket_outcomes(scan_records(bundle)),
        "phases": phases,
    }


def print_table(rows: list[dict]) -> None:
    print(f"{'RUN':<34} {'STATE':<22} {'COST':>8}  {'BRANCHES':<20} VM")
    for row in rows:
        print(f"{row['run']:<34} {row['state']:<22} {row['cost']:>8}  "
              f"{(' '.join(row['branches']) or '-'):<20} {row['vm']}")


def print_detail(row: dict, run_dir: Path) -> None:
    print_table([row])
    print()
    print(f"reason:   {row['reason'] or '-'}")
    print("tickets:  " + (", ".join(f"#{t} {o}" for t, o in sorted(row["tickets"].items())) or "-"))
    print("phases:   " + (" ".join(row["phases"]) or "-"))
    print(f"run dir:  {run_dir}")
    for name in ("night.log", "prepare.log", "run.log", "gh-broker.log", "worktree.patch"):
        if (run_dir / name).is_file():
            print(f"          {name}")
    if row["vm"] not in ("-", ""):
        print(f"VM kept:  nuit-{row['run']} ({row['vm']}); remove it with: night.sh clean {row['run']}")


def main(argv: list[str]) -> int:
    if len(argv) == 4 and argv[0] == "bundle":
        refusal = accept_bundle(Path(argv[1]), Path(argv[2]), argv[3])
        if refusal:
            print(f"runs bundle refused: {refusal[:200]}", file=sys.stderr)
            return 1
        return 0
    if len(argv) == 3 and argv[0] == "logs":
        return 0 if unpack_logs(Path(argv[1]), Path(argv[2])) else 1
    if len(argv) == 6 and argv[0] == "classify":
        run_dir = Path(argv[1])
        state, reason = classify(run_dir, *argv[2:])
        (run_dir / "result.json").write_text(json.dumps({
            "state": state, "reason": reason, "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }) + "\n")
        print(state)
        return 0
    if len(argv) == 2 and argv[0] == "live":
        write_live(Path(argv[1]))
        return 0
    if argv and argv[0] == "status" and len(argv) in (2, 3):
        runs_dir = Path(argv[1])
        if len(argv) == 3:
            run_dir = runs_dir / argv[2]
            if not (run_dir / "run.env").is_file():
                print(f"no night run {argv[2]} under {runs_dir}", file=sys.stderr)
                return 1
            print_detail(summary(run_dir), run_dir)
            return 0
        dirs = sorted(path for path in runs_dir.glob("*") if (path / "run.env").is_file()) if runs_dir.is_dir() else []
        print_table([summary(path) for path in dirs])
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
