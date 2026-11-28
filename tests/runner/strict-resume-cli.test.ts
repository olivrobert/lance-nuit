import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cachedProjectRoot, listRunRows, readRunEventRows, readRunLock, withRunsDb } from "../../src/run/db/index.ts";
import { processStartToken } from "../../src/shared/env/lock.ts";
import { readRunJson, readRunRowOf, suiteRunsDbPath } from "../runs-db.ts";

const runnerEntry = resolve(import.meta.dir, "../../src/runner.ts");
setDefaultTimeout(30_000);

function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function runRunner(cwd: string, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // The kit lives inside the scratch repository: a caller's LANCENUIT_ORIGIN must
  // not leak into the runs this test reads.
  const { LANCENUIT_ORIGIN: _origin, ...env } = process.env;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [runnerEntry, ...args], {
      cwd,
      env: { ...env, PIPELINE_HOME: join(cwd, "shared-kit"), LANCENUIT_DB: suiteRunsDbPath() },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}

function scratchProject() {
  const cwd = mkdtempSync(join(tmpdir(), "strict-resume-cli-"));
  mkdirSync(join(cwd, ".lance-nuit", "pipelines"), { recursive: true });
  writeFileSync(
    join(cwd, ".gitignore"),
    ".counter\nshared-kit/\n.lance-nuit/run/\n.lance-nuit/work-items/\n.lance-nuit/pipeline-history/\n",
  );
  writeFileSync(join(cwd, ".counter"), "0\n");
  writeFileSync(
    join(cwd, ".lance-nuit", "pipelines", "default.ts"),
    `export default ({ pipeline, bashStep, textArtifact }: any) => pipeline("strict-resume")
  .add(bashStep({
    id: "count",
    name: "Count once",
    output: [textArtifact("counted.txt")],
    command: (ctx: any) => {
      const out = ctx.paths.artifact("counted.txt");
      return "n=$(cat .counter); printf '%s\\n' $((n + 1)) > .counter && mkdir -p '" + out.slice(0, out.lastIndexOf("/")) + "' && touch '" + out + "'";
    },
  }))
  .add(bashStep({ id: "stop", name: "Stop here", command: "exit 17", rerunOnResume: true }))
  .build();
`,
  );
  git(cwd, "init", "-q");
  git(cwd, "config", "user.name", "lance-nuit acceptance");
  git(cwd, "config", "user.email", "acceptance@example.invalid");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "fixture");
  return cwd;
}

/** The run `latest` selects for the fixture's pipeline, damaged or not. */
function latestRunId(cwd: string): string | undefined {
  return withRunsDb({}, (db) =>
    listRunRows(db, { projectRoot: cachedProjectRoot(cwd), ticket: "STRICT-1", pipeline: "strict-resume" }),
  ).find((row) => row.isLatest)?.runId;
}

function runsDirs(cwd: string): string[] {
  return readdirSync(join(cwd, ".lance-nuit", "work-items", "STRICT-1", "runs", "strict-resume")).sort();
}

/** Break the snapshot of `runId` while keeping its identity, so it stays the selected run. */
function damage(runId: string): string {
  withRunsDb({}, (db) =>
    db.query("UPDATE runs SET state_json = json_set(state_json, '$.steps', 'lost') WHERE run_id = ?").run(runId),
  );
  return readRunRowOf(runId)!.stateJson;
}

const eventCount = (runId: string) => withRunsDb({}, (db) => readRunEventRows(db, runId)).length;
const lockOf = (runId: string) => withRunsDb({}, (db) => readRunLock(db, runId));
const counter = (cwd: string) => readFileSync(join(cwd, ".counter"), "utf8");

/** The freshness lock belongs to the work item, so a `--fresh` run skips the step whose output is still stamped. */
function expectFreshRunSkippedCountAndReachedStop(runId: string, output: string) {
  expect(output).toContain("Count once — skipped: up to date");
  expect(readRunJson(runId).steps).toMatchObject([
    { id: "count", status: "skipped", attempts: [] },
    { id: "stop", status: "failed", attempts: [{ attempt: 1, status: "failed" }] },
  ]);
}

test.concurrent("damaged latest fails before replay, while --fresh preserves the old run", async () => {
  const cwd = scratchProject();
  try {
    const first = await runRunner(cwd, "STRICT-1");
    expect(first.status).toBe(1);
    expect(counter(cwd)).toBe("1\n");
    const oldRunId = latestRunId(cwd)!;
    const oldEvents = eventCount(oldRunId);
    const dirsBeforeFailure = runsDirs(cwd);
    const damaged = damage(oldRunId);

    const resumed = await runRunner(cwd, "STRICT-1");
    const resumedOutput = `${resumed.stdout}${resumed.stderr}`;
    expect(resumed.status).toBe(1);
    expect(resumedOutput).toContain(`run ${oldRunId} (runs database)`);
    expect(resumedOutput).toContain("--fresh");
    expect(counter(cwd)).toBe("1\n");
    expect(latestRunId(cwd)).toBe(oldRunId);
    expect(readRunRowOf(oldRunId)?.stateJson).toBe(damaged);
    expect(runsDirs(cwd)).toEqual(dirsBeforeFailure);
    expect(eventCount(oldRunId)).toBe(oldEvents);

    const fresh = await runRunner(cwd, "STRICT-1", "--fresh");
    expect(fresh.status).toBe(1);
    const freshRunId = latestRunId(cwd)!;
    expect(freshRunId).not.toBe(oldRunId);
    expectFreshRunSkippedCountAndReachedStop(freshRunId, `${fresh.stdout}${fresh.stderr}`);
    expect(counter(cwd)).toBe("1\n");
    expect(readRunRowOf(oldRunId)?.stateJson).toBe(damaged);
    expect(eventCount(oldRunId)).toBe(oldEvents);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.concurrent("explicit --run rejects damaged state without changing another latest run", async () => {
  const cwd = scratchProject();
  try {
    expect((await runRunner(cwd, "STRICT-1")).status).toBe(1);
    const oldRunId = latestRunId(cwd)!;
    const oldLockBefore = lockOf(oldRunId);

    const fresh = await runRunner(cwd, "STRICT-1", "--fresh");
    expect(fresh.status).toBe(1);
    const currentRunId = latestRunId(cwd)!;
    expect(currentRunId).not.toBe(oldRunId);
    expectFreshRunSkippedCountAndReachedStop(currentRunId, `${fresh.stdout}${fresh.stderr}`);
    expect(counter(cwd)).toBe("1\n");
    const damaged = damage(oldRunId);

    const explicit = await runRunner(cwd, "STRICT-1", "--run", oldRunId);
    expect(explicit.status).toBe(1);
    expect(`${explicit.stdout}${explicit.stderr}`).toContain(`run ${oldRunId} (runs database)`);
    expect(latestRunId(cwd)).toBe(currentRunId);
    expect(counter(cwd)).toBe("1\n");
    expect(readRunRowOf(oldRunId)?.stateJson).toBe(damaged);
    expect(lockOf(oldRunId)).toEqual(oldLockBefore);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** A live process that is not a runner, killed whatever the test outcome. */
async function withSleeper(run: (pid: number) => Promise<void>): Promise<void> {
  const sleeper = spawn("sleep", ["30"]);
  try {
    const pid = sleeper.pid;
    if (pid === undefined) throw new Error("sleep did not start");
    await run(pid);
  } finally {
    sleeper.kill();
  }
}

async function runAfterFirstFailure(cwd: string) {
  expect((await runRunner(cwd, "STRICT-1")).status).toBe(1);
  expect(counter(cwd)).toBe("1\n");
  return { runId: latestRunId(cwd)!, dirs: runsDirs(cwd) };
}

function setLockPid(runId: string, pid: number, pidStart?: string | null): void {
  withRunsDb({}, (db) =>
    db
      .query("UPDATE run_locks SET pid = ?, pid_start = COALESCE(?, pid_start) WHERE run_id = ?")
      .run(pid, pidStart ?? null, runId),
  );
}

test.concurrent("a recycled pid in the run lock does not make the implicit resume start over", async () => {
  const cwd = scratchProject();
  try {
    const first = await runAfterFirstFailure(cwd);
    await withSleeper(async (pid) => {
      // The dead runner's pid was recycled: only the pid changes, the recorded start
      // token is still the dead runner's.
      setLockPid(first.runId, pid);
      const eventsBefore = eventCount(first.runId);

      const resumed = await runRunner(cwd, "STRICT-1");
      expect(`${resumed.stdout}${resumed.stderr}`).not.toContain("held by another runner process");
      expect(lockOf(first.runId)?.pid).not.toBe(pid);
      expect(eventCount(first.runId)).toBeGreaterThan(eventsBefore);
      expect(resumed.status).toBe(1);
      expect(counter(cwd)).toBe("1\n");
      expect(runsDirs(cwd)).toEqual(first.dirs);
      expect(latestRunId(cwd)).toBe(first.runId);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.concurrent("a run held by a live runner stops the implicit resume with the options", async () => {
  const cwd = scratchProject();
  try {
    const first = await runAfterFirstFailure(cwd);
    await withSleeper(async (pid) => {
      setLockPid(first.runId, pid, processStartToken(pid));
      const lockBefore = lockOf(first.runId);
      const eventsBefore = eventCount(first.runId);

      const refused = await runRunner(cwd, "STRICT-1");
      const output = `${refused.stdout}${refused.stderr}`;
      expect(refused.status).toBe(1);
      expect(output).toContain("held by another runner process");
      expect(output).toContain(`pid ${pid}`);
      expect(output).toContain("--run");
      expect(output).toContain("--fresh");
      expect(counter(cwd)).toBe("1\n");
      expect(runsDirs(cwd)).toEqual(first.dirs);
      expect(lockOf(first.runId)).toEqual(lockBefore);
      expect(eventCount(first.runId)).toBe(eventsBefore);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
