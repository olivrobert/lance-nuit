"""Offline checks of night.sh: fake incus and systemd, real git and broker."""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import tarfile
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("night_report", HERE / "night_report.py")
night_report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(night_report)

VM_ROOT = "/srv/project"


def scan_of(scan_id, tickets, started="2026-11-14T21:35:00Z", finished=True, project_root=VM_ROOT):
    return {"scanId": scan_id, "projectRoot": project_root, "projectName": "project",
            "record": {"version": 1, "project": "owner/hypnose", "startedAt": started,
                       "finishedAt": "2026-11-14T22:00:00Z" if finished else None, "abort": None,
                       "discovered": list(tickets), "tickets": tickets}}


def run_of(state, cost=None, project_root=VM_ROOT):
    log_dir = f"{project_root}/.lance-nuit/work-items/{state.get('ticket', 'x')}/runs/claude/{state['runId']}"
    return {"runId": state["runId"], "projectRoot": project_root, "projectName": "project", "historyOnly": False,
            "state": state, "isLatest": True, "logDir": log_dir, "origin": None, "branch": None,
            "commitSha": None, "closure": None,
            "metrics": {"costUsd": cost, "costEstimated": False, "costUnknown": cost is None, "durationMs": None,
                        "tokens": {"input": None, "output": None, "cacheRead": None, "cacheWrite": None}},
            "events": [{"seq": 1, "event": {"ts": "2026-11-14T21:36:00Z", "type": "run.started",
                                            "runId": state["runId"]}}]}


def bundle_of(scans=(), runs=()):
    return {"format": "lance-nuit.runs-bundle", "version": 1, "exportedAt": "2026-11-14T22:00:00Z",
            "runs": list(runs), "scans": list(scans)}

FAKE_INCUS = r'''#!/usr/bin/env python3
import json, os, shutil, sys
from pathlib import Path
args = sys.argv[1:]
with open(os.environ["CALL_LOG"], "a") as log:
    log.write(" ".join(args) + "\n")
state = Path(os.environ["INCUS_STATE"])
exists, started = state / "vm", state / "started"
line = " ".join(args)
def device(name):
    return state / f"device-{name}"
if args[0] == "copy":
    exists.touch()
elif args[0] == "delete":
    exists.unlink(missing_ok=True); started.unlink(missing_ok=True)
elif args[0] == "start":
    started.touch()
elif args[0] == "stop":
    started.unlink(missing_ok=True)
elif args[0] in ("info", "query"):
    if not exists.exists():
        sys.exit(1)
    print(json.dumps({"status": "Running" if started.exists() else "Stopped"}))
elif args[:2] == ["config", "show"]:
    print("devices:\n  eth0:\n    network: incusbr0\n    type: nic")
elif args[:3] == ["config", "device", "get"]:
    sys.exit(0 if device(args[4]).exists() else 1)
elif args[:3] == ["config", "device", "add"]:
    device(args[4]).touch()
elif args[:3] == ["config", "device", "remove"]:
    device(args[4]).unlink(missing_ok=True)
elif args[:2] == ["file", "pull"]:
    source = Path(os.environ.get("FETCH_DIR", "/nonexistent")) / Path(args[2]).name
    if not source.exists():
        sys.exit(1)
    shutil.copy(source, args[3])
elif args[0] == "exec":
    if not started.exists():
        sys.exit(1)
    if "vm-prepare.sh" in line:
        sys.exit(int(os.environ.get("PREPARE_EXIT", "0")))
    if "export-runs" in line and "--out" not in line:
        if not os.environ.get("LIVE_BUNDLE"):
            sys.exit(1)
        sys.stdout.buffer.write(Path(os.environ["LIVE_BUNDLE"]).read_bytes())
    if "systemctl show" in line:
        print("SubState=" + os.environ.get("VM_UNIT_SUB", "exited"))
        print("Result=" + os.environ.get("VM_UNIT_RESULT", "success"))
        print("ExecMainStatus=" + os.environ.get("VM_UNIT_STATUS", "0"))
if not sys.stdin.isatty():
    sys.stdin.read()
'''


class NightTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "calls"
        self.state = self.root / "incus-state"
        self.state.mkdir()
        self.home = self.root / "home"
        self.secrets = self.root / "shm"
        self.secrets.mkdir()
        self.token = self.root / "claude-oauth-token"
        self.token.write_text("sk-ant-oat-fixture\n")
        self.token.chmod(0o600)
        self.gh_token = self.root / "gh-broker-token"
        self.gh_token.write_text("github_pat_fixture\n")
        self.gh_token.chmod(0o600)
        self.env = dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}", CALL_LOG=str(self.log),
                        INCUS_STATE=str(self.state), PIPELINE_HOME=str(self.home),
                        NIGHT_TOKEN_FILE=str(self.token), NIGHT_GH_TOKEN_FILE=str(self.gh_token),
                        NIGHT_SECRETS_ROOT=str(self.secrets),
                        NIGHT_GATEWAY="127.0.0.1", NIGHT_POLL_SECONDS="0",
                        GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1")
        for inherited in ("LANCENUIT_ORIGIN", "LANCENUIT_DB"):
            self.env.pop(inherited, None)
        self.executable("incus", FAKE_INCUS)
        self.executable("lancenuit", '#!/bin/sh\nprintf "lancenuit %s\\n" "$*" >> "$CALL_LOG"\n')
        self.executable("gh", '#!/bin/sh\nexit "${AUTH_EXIT:-0}"\n')
        self.executable("loginctl", "#!/bin/sh\necho yes\n")
        self.executable("systemd-inhibit", "#!/bin/sh\nexit 0\n")
        self.executable("systemd-run", '#!/bin/sh\nprintf "systemd-run %s\\n" "$*" >> "$CALL_LOG"\n')
        self.executable("systemctl", '#!/bin/sh\nexit "${HOST_UNIT_EXIT:-3}"\n')
        self.project = self.make_project()

    def executable(self, name, content):
        path = self.bin / name
        path.write_text(content)
        path.chmod(0o755)

    def git(self, *args, cwd=None):
        return subprocess.run(["git", *args], cwd=cwd or self.project, env=self.env, check=True,
                              capture_output=True, text=True).stdout.strip()

    def make_project(self):
        origin = self.root / "origin.git"
        project = self.root / "hypnose"
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True, env=self.env)
        subprocess.run(["git", "init", "-q", "-b", "main", str(project)], check=True, env=self.env)
        (project / ".lance-nuit/pipelines").mkdir(parents=True)
        (project / ".lance-nuit/pipelines/claude.ts").write_text("export default {};\n")
        (project / ".lance-nuit/vm-prepare.sh").write_text("#!/bin/sh\n")
        (project / ".lance-nuit/config.json").write_text(json.dumps(
            {"baseBranch": "main", "workItem": {"project": "owner/hypnose"}}))
        self.project = project
        self.git("add", "-A")
        self.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init")
        self.git("remote", "add", "origin", str(origin))
        self.git("push", "-q", "origin", "main")
        return project

    def night(self, *args, **environment):
        return subprocess.run(["bash", str(HERE / "night.sh"), *args], env=dict(self.env, **environment),
                              input="", text=True, capture_output=True, timeout=60)

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def index(self, prefix):
        return next(i for i, call in enumerate(self.calls()) if call.startswith(prefix))

    def make_run(self, run_id="hypnose-20261114-213000", phases=()):
        run_dir = self.home / "night-runs" / run_id
        (run_dir / "phases").mkdir(parents=True)
        (run_dir / "run.env").write_text(
            f"PROJECT={self.project}\nPIPELINE=claude\nBASE=main\nREPO=owner/hypnose\n")
        for phase in phases:
            (run_dir / "phases" / phase).write_text("")
        return run_id, run_dir

    def fetched(self, scan_tickets, states=(), name="fetch", project_root=VM_ROOT):
        """What the VM leaves in /tmp/night-out: the runs bundle and the logs archive."""
        fetch = self.root / name
        logs = fetch / ".lance-nuit/work-items"
        logs.mkdir(parents=True)
        for state in states:
            folder = logs / state["ticket"] / "runs/claude" / state["runId"]
            folder.mkdir(parents=True)
            (folder / "feed.jsonl").write_text('{"type":"runner.finished"}\n')
        with tarfile.open(fetch / "lance-nuit.tgz", "w:gz") as archive:
            archive.add(logs, arcname=".lance-nuit/work-items")
        (fetch / "runs-bundle.json").write_text(json.dumps(bundle_of(
            [scan_of("20261114T213500000Z-claude-1", scan_tickets, project_root=project_root)],
            [run_of(state, project_root=project_root) for state in states])))
        return str(fetch)

    def imports(self):
        return [call for call in self.calls() if call.startswith("lancenuit import-runs")]

    def live(self, run_dir):
        return json.loads((run_dir / "live.json").read_text())

    # -- start --------------------------------------------------------------

    def test_start_refuses_a_token_others_can_read(self):
        self.token.chmod(0o644)
        result = self.night("start", "--project", str(self.project), "--pipeline", "claude")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("mode 644", result.stderr)
        self.assertEqual(self.calls(), [])
        self.assertFalse((self.home / "night-runs").exists())

    def test_start_refuses_a_night_without_the_broker_token(self):
        self.gh_token.unlink()
        result = self.night("start", "--project", str(self.project), "--pipeline", "claude")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no GitHub token for the broker", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_the_broker_token_never_reaches_the_vm(self):
        run_id, _ = self.make_run()
        self.night("_run", run_id, FETCH_DIR=self.fetched({}))
        self.assertNotIn("github_pat_fixture", "\n".join(self.calls()))

    def test_start_refuses_a_base_branch_github_does_not_have(self):
        (self.project / "README").write_text("local only\n")
        self.git("add", "-A")
        self.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "unpushed")
        result = self.night("start", "--project", str(self.project), "--pipeline", "claude")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not pushed", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_start_refuses_a_pipeline_the_base_branch_does_not_carry(self):
        result = self.night("start", "--project", str(self.project), "--pipeline", "codex")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(".lance-nuit/pipelines/codex.ts is not committed on main", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_start_hands_the_night_to_a_user_unit_that_blocks_sleep(self):
        result = self.night("start", "--project", str(self.project), "--pipeline", "claude")
        self.assertEqual(result.returncode, 0, result.stderr)
        [launch] = self.calls()
        run_id = launch.split("--unit nuit-", 1)[1].split()[0]
        self.assertRegex(run_id, r"^hypnose-\d{8}-\d{6}$")
        self.assertIn("--user", launch)
        self.assertRegex(launch, r"systemd-inhibit --what=sleep .*/night\.sh _run " + run_id + "$")
        run_env = (self.home / "night-runs" / run_id / "run.env").read_text()
        self.assertIn("REPO=owner/hypnose", run_env)
        self.assertIn("PIPELINE=claude", run_env)

    def test_start_records_the_origin_its_caller_names(self):
        result = self.night("start", "--project", str(self.project), "--pipeline", "claude",
                            LANCENUIT_ORIGIN="chief:f-42")
        self.assertEqual(result.returncode, 0, result.stderr)
        [run_dir] = (self.home / "night-runs").iterdir()
        self.assertEqual((run_dir / "origin").read_text(), "chief:f-42\n")

    def test_start_ignores_an_origin_that_is_not_a_plain_name(self):
        result = self.night("start", "--project", str(self.project), "--pipeline", "claude",
                            LANCENUIT_ORIGIN="../x; rm -rf /")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ignoring LANCENUIT_ORIGIN", result.stderr)
        [run_dir] = (self.home / "night-runs").iterdir()
        self.assertFalse((run_dir / "origin").exists())

    def test_resume_hands_the_night_to_its_new_origin_and_keeps_the_old_one_without(self):
        run_id, run_dir = self.make_run(phases=("vm", "code"))
        (run_dir / "origin").write_text("chief:first\n")
        self.night("resume", run_id)
        self.assertEqual((run_dir / "origin").read_text(), "chief:first\n")
        self.night("resume", run_id, LANCENUIT_ORIGIN="chief:second")
        self.assertEqual((run_dir / "origin").read_text(), "chief:second\n")

    # -- the unit -----------------------------------------------------------

    def test_live_json_follows_the_vm_during_the_run_then_settles_on_the_fetch(self):
        run_id, run_dir = self.make_run()
        running = {"runId": "r1", "ticket": "18", "name": "claude", "status": "RUNNING",
                   "updatedAt": "2026-11-14T21:40:00Z",
                   "steps": [{"id": "triage", "status": "done", "control": {"duration_ms": 38000}},
                             {"id": "tests", "status": "running",
                              "attempts": [{"attempt": 1, "status": "failed"}, {"attempt": 2, "status": "running"}]},
                             {"id": "commit", "status": "pending"}]}
        pulled = Path(self.fetched({"18": {"state": "running", "startedAt": "2026-11-14T21:36:00Z"}, "19": {"state": "pending"}},
                                   [running], name="vm")) / "runs-bundle.json"
        done = dict(running, status="PASS", steps=[dict(step, status="done") for step in running["steps"]])
        result = self.night("_run", run_id, LIVE_BUNDLE=str(pulled),
                            FETCH_DIR=self.fetched({"18": {"state": "done", "outcome": "fixed", "runId": "r1"}}, [done]),
                            VM_UNIT_RESULT="exit-code", VM_UNIT_STATUS="1")
        self.assertNotEqual(result.returncode, 0)
        [live_run] = json.loads((run_dir / "live-bundle.json").read_text())["runs"]
        self.assertEqual(live_run["state"]["status"], "RUNNING")
        self.assertTrue((run_dir / ".lance-nuit/work-items/18/runs/claude/r1/feed.jsonl").is_file())
        remap = f"--remap-project /srv/project={run_dir.resolve()}"
        self.assertEqual(self.imports(), [f"lancenuit import-runs {run_dir}/live-bundle.json {remap}",
                                          f"lancenuit import-runs {run_dir}/.lance-nuit/runs-bundle.json {remap}"])
        live = self.live(run_dir)
        self.assertEqual(live["format"], "night-live/1")
        self.assertEqual(live["phase"]["name"], "run")
        self.assertEqual([phase["name"] for phase in live["phasesDone"]],
                         ["vm", "secrets", "boot", "code", "broker", "prepare"])
        self.assertEqual(live["result"]["state"], "failed")
        [ticket] = live["tickets"]
        self.assertEqual((ticket["ticket"], ticket["outcome"], ticket["run"]["status"]), ("18", "fixed", "PASS"))
        self.assertEqual([(step["id"], step["attempt"]) for step in ticket["run"]["steps"]],
                         [("triage", None), ("tests", 2), ("commit", None)])
        self.assertIsNotNone(live["contactAt"])

    def test_a_stuck_or_silent_vm_leaves_live_json_without_contact(self):
        run_id, run_dir = self.make_run()
        result = self.night("_run", run_id, PREPARE_EXIT="1")
        self.assertNotEqual(result.returncode, 0)
        live = self.live(run_dir)
        self.assertEqual((live["phase"]["name"], live["contactAt"], live["tickets"]), ("prepare", None, []))
        self.assertEqual(live["result"]["reason"], "phase prepare failed")

    def test_acl_and_token_are_in_place_before_the_first_boot(self):
        run_id, run_dir = self.make_run()
        result = self.night("_run", run_id, FETCH_DIR=self.fetched({}))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        vm = f"nuit-{run_id}"
        self.assertLess(self.index(f"copy nuit-template/clean {vm}"), self.index(f"config device add {vm} eth0 nic network=nuitbr0"))
        self.assertLess(self.index(f"config device add {vm} eth0"), self.index(f"start {vm}"))
        secrets = self.index(f"config device add {vm} secrets disk source={self.secrets}/nuit-{run_id}")
        self.assertLess(secrets, self.index(f"start {vm}"))
        self.assertIn("readonly=true", self.calls()[secrets])

    def test_the_vm_run_gets_the_token_as_a_credential_and_a_time_limit(self):
        run_id, _ = self.make_run()
        self.night("_run", run_id, FETCH_DIR=self.fetched({}))
        [unit] = [call for call in self.calls() if " -- systemd-run " in call]
        self.assertIn("--uid nuit", unit)
        self.assertIn("--property=RuntimeMaxSec=7h", unit)
        self.assertIn("--property=LoadCredential=claude:/mnt/nuit-secrets/claude-oauth-token", unit)
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", "\n".join(self.calls()))
        self.assertNotIn("sk-ant-oat-fixture", "\n".join(self.calls()))

    def test_the_agent_can_commit_in_the_project_clone(self):
        run_id, _ = self.make_run()
        self.night("_run", run_id, FETCH_DIR=self.fetched({}))
        calls = "\n".join(self.calls())
        self.assertLess(calls.index("git clone"), calls.index("config user.name lance-nuit"))
        self.assertIn("config user.email", calls)

    def test_a_passed_run_deletes_the_vm_and_the_token(self):
        run_id, run_dir = self.make_run()
        result = self.night("_run", run_id, FETCH_DIR=self.fetched({}))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads((run_dir / "result.json").read_text())["state"], "passed")
        self.assertIn(f"delete nuit-{run_id} --force", self.calls())
        self.assertEqual(list(self.secrets.iterdir()), [])
        self.assertTrue((run_dir / ".lance-nuit/runs-bundle.json").is_file())
        self.assertFalse((run_dir / "runs-bundle.json").exists())

    def test_a_bundle_of_another_project_is_neither_kept_nor_imported(self):
        run_id, run_dir = self.make_run()
        result = self.night("_run", run_id, FETCH_DIR=self.fetched(
            {"18": {"state": "done", "outcome": "fixed"}}, [{"runId": "r1", "ticket": "18", "status": "PASS"}],
            project_root="/home/someone/app"))
        self.assertIn("belongs to another project", result.stdout + result.stderr)
        self.assertEqual(self.imports(), [])
        self.assertFalse((run_dir / ".lance-nuit/runs-bundle.json").exists())
        self.assertEqual(json.loads((run_dir / "result.json").read_text())["reason"], "no scan record came back")

    def test_the_fetch_brings_back_logs_and_bundle_but_never_a_database(self):
        run_id, _ = self.make_run()
        self.night("_run", run_id, FETCH_DIR=self.fetched({}))
        pulls = [call.split()[2] for call in self.calls() if call.startswith("file pull")]
        self.assertIn(f"nuit-{run_id}/tmp/night-out/runs-bundle.json", pulls)
        self.assertFalse(any("sqlite" in pull for pull in pulls))
        log = self.log.read_text()
        self.assertRegex(log, r'(?s)lancenuit export-runs --project "\$2" --out "\$out/runs-bundle\.json"'
                              r'.*tar czf "\$out/lance-nuit\.tgz" \.lance-nuit/work-items\n.*_ main /srv/project\n')

    def test_a_failed_run_keeps_the_vm_stopped_without_its_token(self):
        run_id, run_dir = self.make_run()
        result = self.night("_run", run_id, FETCH_DIR=self.fetched({"18": {"state": "done", "outcome": "failed"}}),
                            VM_UNIT_RESULT="exit-code", VM_UNIT_STATUS="1")
        self.assertNotEqual(result.returncode, 0)
        outcome = json.loads((run_dir / "result.json").read_text())
        self.assertEqual(outcome["state"], "failed")
        self.assertIn("the VM run exited 1", outcome["reason"])
        self.assertFalse(any(call.startswith("delete") for call in self.calls()))
        self.assertLess(self.index(f"stop nuit-{run_id}"), self.index(f"config device remove nuit-{run_id} secrets"))
        self.assertEqual(list(self.secrets.iterdir()), [])

    def test_a_failed_preparation_stops_the_night_before_the_agent(self):
        run_id, run_dir = self.make_run()
        result = self.night("_run", run_id, PREPARE_EXIT="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(" -- systemd-run " in call for call in self.calls()))
        self.assertEqual(json.loads((run_dir / "result.json").read_text())["reason"], "phase prepare failed")
        self.assertFalse(any(call.startswith("delete") for call in self.calls()))

    def test_the_time_limit_reads_as_a_cut_night(self):
        run_id, run_dir = self.make_run()
        self.night("_run", run_id, FETCH_DIR=self.fetched({"18": {"state": "running"}}),
                   VM_UNIT_SUB="failed", VM_UNIT_RESULT="timeout", VM_UNIT_STATUS="143")
        self.assertEqual(json.loads((run_dir / "result.json").read_text())["state"], "cut")

    def test_resume_skips_the_phases_already_marked(self):
        run_id, _ = self.make_run(phases=("vm", "code"))
        (self.state / "vm").touch()
        self.night("_run", run_id, FETCH_DIR=self.fetched({}))
        self.assertFalse(any(call.startswith("copy") for call in self.calls()))
        self.assertFalse(any("in.bundle" in call for call in self.calls()))
        self.assertTrue(any(call.startswith(f"config device add nuit-{run_id} secrets") for call in self.calls()))
        self.assertTrue(any("vm-prepare.sh" in call for call in self.calls()))

    def test_resume_passes_the_replay_flag_to_the_vm_run(self):
        run_id, run_dir = self.make_run(phases=("vm", "code"))
        result_file = run_dir / "result.json"
        result_file.write_text("{}")
        self.night("resume", run_id, "--replay-interrupted")
        self.assertFalse(result_file.exists())
        [launch] = self.calls()
        self.assertTrue(launch.endswith(f"_run {run_id} --replay-interrupted"), launch)

    def test_the_broker_dies_with_the_unit(self):
        run_id, run_dir = self.make_run()
        self.night("_run", run_id, FETCH_DIR=self.fetched({}))
        port = int((run_dir / "broker.port").read_text())
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", port))
        self.assertTrue((run_dir / "gh-broker.log").exists())

    # -- clean --------------------------------------------------------------

    def test_clean_refuses_a_running_night(self):
        run_id, _ = self.make_run()
        result = self.night("clean", run_id, HOST_UNIT_EXIT="0")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls(), [])

    def test_clean_deletes_the_vm_and_keeps_the_run_dir(self):
        run_id, run_dir = self.make_run()
        (self.state / "vm").touch()
        result = self.night("clean", run_id)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"delete nuit-{run_id} --force", self.calls())
        self.assertTrue((run_dir / "run.env").exists())

    def test_a_run_id_cannot_leave_the_runs_directory(self):
        result = self.night("clean", "../../etc")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("invalid run id", result.stderr)


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.run_dir = Path(self.directory.name)
        (self.run_dir / "phases").mkdir()
        self.scans, self.runs = [], []

    def save(self, path=".lance-nuit/runs-bundle.json"):
        target = self.run_dir / path
        target.parent.mkdir(exist_ok=True)
        target.write_text(json.dumps(bundle_of(self.scans, self.runs)))
        return target

    def scan(self, scan_id, tickets, started="2026-11-15T01:00:00Z", finished=True):
        self.scans.append(scan_of(scan_id, tickets, started, finished))
        self.save()

    def accept(self, data, raw=None):
        pulled = self.run_dir / "pulled.json"
        pulled.write_text(raw if raw is not None else json.dumps(data))
        dest = self.run_dir / "accepted.json"
        return night_report.accept_bundle(pulled, dest, VM_ROOT), dest

    def test_a_resumed_scan_has_the_last_word_on_a_ticket(self):
        self.scan("b-resumed", {"18": {"state": "done", "outcome": "fixed"}}, started="2026-11-15T02:00:00Z")
        self.scan("a-first", {"18": {"state": "running"}}, started="2026-11-15T01:00:00Z", finished=False)
        (self.run_dir / "phases/bundle-verified").write_text("")
        self.assertEqual(night_report.classify(self.run_dir, "", "success", "0", "0"), ("passed", "#18 fixed"))

    def test_an_escalated_ticket_keeps_the_vm(self):
        self.scan("1", {"18": {"state": "done", "outcome": "escalated"}})
        self.assertEqual(night_report.classify(self.run_dir, "", "success", "0", "0"), ("failed", "#18 escalated"))

    def test_a_fixed_ticket_needs_a_verified_bundle(self):
        self.scan("1", {"18": {"state": "done", "outcome": "fixed"}})
        self.assertEqual(night_report.classify(self.run_dir, "", "success", "0", "0")[0], "failed")

    def test_a_running_ticket_reads_its_root_run_touched_since_it_started(self):
        states = [
            {"runId": "old", "ticket": "18", "updatedAt": "2026-11-14T20:00:00Z"},
            {"runId": "resumed", "ticket": "18", "updatedAt": "2026-11-14T21:50:00Z"},
            {"runId": "child", "rootRunId": "resumed", "ticket": "18", "updatedAt": "2026-11-14T21:55:00Z"},
            {"runId": "other", "ticket": "19", "updatedAt": "2026-11-14T21:59:00Z"},
        ]
        entry = {"state": "running", "startedAt": "2026-11-14T21:30:00Z"}
        self.assertEqual(night_report.ticket_run("18", entry, states)["runId"], "resumed")
        self.assertIsNone(night_report.ticket_run("18", {"state": "pending"}, states))
        self.assertEqual(night_report.ticket_run("18", {"state": "done", "runId": "old"}, states)["runId"], "old")

    def test_live_lists_the_tickets_found_and_drops_names_that_could_be_paths(self):
        self.scan("1", {"18": {"state": "running"}, "../x": {"state": "done"}}, finished=False)
        self.scans[0]["record"]["discovered"] = ["17", "18"]
        self.save()
        self.assertEqual([(t["ticket"], t["state"]) for t in night_report.live(self.run_dir)["tickets"]],
                         [("17", "pending"), ("18", "running")])

    def test_live_reads_the_latest_of_the_fetch_and_the_live_pull(self):
        self.scan("1", {"18": {"state": "done", "outcome": "fixed"}})
        fetched = self.run_dir / ".lance-nuit/runs-bundle.json"
        self.scans = [scan_of("1", {"18": {"state": "running"}}, finished=False)]
        pulled = self.save("live-bundle.json")
        os.utime(fetched, (1_000, 1_000))
        self.assertEqual(night_report.live(self.run_dir)["tickets"][0]["state"], "running")
        os.utime(pulled, (500, 500))
        self.assertEqual(night_report.live(self.run_dir)["tickets"][0]["state"], "done")

    def test_a_bundle_is_accepted_whole_and_keeps_only_log_dirs_of_the_vm_project(self):
        inside = run_of({"runId": "r1", "ticket": "18"})
        outside = dict(run_of({"runId": "r2", "ticket": "18"}), logDir="/home/olivier/.ssh")
        climbing = dict(run_of({"runId": "r3", "ticket": "18"}), logDir="/srv/project/../../home/olivier")
        refusal, dest = self.accept(bundle_of([scan_of("1", {})], [inside, outside, climbing]))
        self.assertIsNone(refusal)
        self.assertFalse((self.run_dir / "pulled.json").exists())
        runs = json.loads(dest.read_text())["runs"]
        self.assertEqual([run["logDir"] for run in runs], [inside["logDir"], None, None])

    def test_a_bundle_that_breaks_the_format_is_refused_and_the_previous_one_kept(self):
        good = bundle_of([scan_of("1", {})], [run_of({"runId": "r1"})])
        self.assertIsNone(self.accept(good)[0])
        cases = {
            "another version": (dict(good, version=2), None),
            "another project": (bundle_of([], [run_of({"runId": "r1"}, project_root="/home/olivier/app")]), None),
            "a scan of another project": (bundle_of([scan_of("1", {}, project_root="/")]), None),
            "a path for a run id": (bundle_of([], [run_of({"runId": "../r1"})]), None),
            "a state of another run": (bundle_of([], [dict(run_of({"runId": "r1"}), state={"runId": "r2"})]), None),
            "a missing field": (bundle_of([], [{k: v for k, v in run_of({"runId": "r1"}).items() if k != "metrics"}]), None),
            "a run twice": (bundle_of([], [run_of({"runId": "r1"})] * 2), None),
            "NaN": (None, json.dumps(good).replace('"version": 1', '"version": NaN')),
            "a duplicate key": (None, json.dumps(good)[:-1] + ', "runs": []}'),
            "not JSON": (None, "{"),
        }
        for name, (data, raw) in cases.items():
            with self.subTest(name):
                refusal, dest = self.accept(data, raw)
                self.assertIsNotNone(refusal)
                self.assertEqual(json.loads(dest.read_text())["runs"][0]["runId"], "r1")
                self.assertFalse((self.run_dir / "pulled.json").exists())

    def test_an_oversized_or_linked_bundle_is_refused(self):
        target = self.run_dir / "elsewhere.json"
        target.write_text(json.dumps(bundle_of()))
        pulled = self.run_dir / "pulled.json"
        pulled.symlink_to(target)
        self.assertIn("cannot open", night_report.accept_bundle(pulled, self.run_dir / "dest.json", VM_ROOT))
        pulled.write_bytes(b" " * (night_report.MAX_BUNDLE_BYTES + 1))
        self.assertIn("exceeds", night_report.accept_bundle(pulled, self.run_dir / "dest.json", VM_ROOT))
        self.assertFalse((self.run_dir / "dest.json").exists())

    def test_the_logs_archive_may_hold_the_work_items_only(self):
        archive = self.run_dir / "lance-nuit.tgz"
        for name, kind in (("run.env", tarfile.REGTYPE), (".lance-nuit/runs-bundle.json", tarfile.REGTYPE),
                           (".lance-nuit/work-items/evil", tarfile.SYMTYPE)):
            with self.subTest(name), tarfile.open(archive, "w:gz") as tar:
                member = tarfile.TarInfo(name)
                member.type, member.linkname = kind, "/etc" if kind == tarfile.SYMTYPE else ""
                tar.addfile(member, io.BytesIO(b""))
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertFalse(night_report.unpack_logs(self.run_dir, archive))
            self.assertFalse((self.run_dir / "run.env").exists())
            self.assertFalse((self.run_dir / "logs.part").exists())
        with tarfile.open(archive, "w:gz") as tar:
            data = b'{"type":"runner.finished"}\n'
            member = tarfile.TarInfo(".lance-nuit/work-items/18/runs/claude/r1/feed.jsonl")
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))
        self.assertTrue(night_report.unpack_logs(self.run_dir, archive))
        self.assertTrue((self.run_dir / ".lance-nuit/work-items/18/runs/claude/r1/feed.jsonl").is_file())

    def test_a_running_run_shows_its_spend_and_age_before_any_total(self):
        state = {"runId": "fork", "status": "RUNNING", "createdAt": "2026-11-14T21:00:00Z", "inheritedSpendUsd": 1.5,
                 "steps": [{"id": "plan", "status": "done", "control": {"total_cost_usd": 0.25}},
                           {"id": "code", "status": "running", "control": {"total_cost_usd": 0.5}},
                           {"id": "commit", "status": "pending"}]}
        now = night_report.parse_iso("2026-11-14T21:10:00Z")
        view = night_report.run_view(state, now)
        self.assertEqual((view["costUsd"], view["durationMs"], view["outcome"]), (2.25, 600000, None))

    def test_a_running_run_nobody_holds_reads_as_aborted_and_stops_aging(self):
        state = {"runId": "r", "status": "RUNNING", "createdAt": "2026-11-14T21:00:00Z",
                 "updatedAt": "2026-11-14T21:05:00Z", "steps": [{"id": "code", "status": "running"}]}
        now = night_report.parse_iso("2026-11-15T09:00:00Z")
        view = night_report.run_view(state, now, held=False)
        self.assertEqual((view["status"], view["interrupted"], view["durationMs"]), ("ABORTED", True, 300000))
        self.assertEqual([step["status"] for step in view["steps"]], ["aborted"])
        self.assertEqual([step["status"] for step in night_report.run_view(state, now)["steps"]], ["running"])
        self.runs.append(run_of(dict(state, ticket="18")))
        self.scan("1", {"18": {"state": "done", "outcome": "failed", "runId": "r"}})
        run = night_report.live(self.run_dir)["tickets"][0]["run"]
        self.assertEqual((run["status"], run["durationMs"]), ("ABORTED", 300000))

    def test_a_run_not_charged_yet_has_no_cost(self):
        state = {"runId": "r", "status": "RUNNING", "createdAt": "2026-11-14T21:00:00Z",
                 "steps": [{"id": "plan", "status": "pending"}]}
        self.assertIsNone(night_report.run_view(state)["costUsd"])

    def test_a_finished_run_keeps_its_recorded_duration_and_a_failure_says_where(self):
        state = {"runId": "r", "status": "FAIL", "createdAt": "2026-11-14T21:00:00Z",
                 "total_control": {"duration_ms": 1234, "total_cost_usd": 0.1},
                 "outcome": {"phase": "tests", "reason": "3 tests failed", "resumable": True},
                 "steps": [{"id": "tests", "status": "failed", "control": {"total_cost_usd": 0.1}}]}
        view = night_report.run_view(state)
        self.assertEqual((view["durationMs"], view["costUsd"]), (1234, 0.1))
        self.assertEqual(view["outcome"], {"phase": "tests", "reason": "3 tests failed"})
        self.assertIsNone(night_report.run_view(dict(state, status="STOPPED"))["outcome"])

    def test_cost_counts_root_runs_only(self):
        self.runs = [
            run_of({"runId": "a"}, cost=2.5),
            run_of({"runId": "b", "parentRunId": "a"}, cost=9.0),
            run_of({"runId": "c"}, cost=0.5),
            run_of({"runId": "d"}),
        ]
        self.save()
        self.assertEqual(night_report.cost_usd(night_report.read_bundle(self.run_dir / ".lance-nuit/runs-bundle.json")), 3.0)
        self.assertIsNone(night_report.cost_usd(night_report.read_bundle(self.run_dir / "absent.json")))


if __name__ == "__main__":
    unittest.main()
