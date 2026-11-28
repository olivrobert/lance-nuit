import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { forgetRun, runLockPid, type SeedRunOptions, seedRun } from "../../../../tests/runs-db.ts";
import { processStartToken } from "../../../shared/env/lock.js";
import type { PersistedRun } from "../../persisted.js";
import { claimRun, isRunHeld, releaseRun, runLockHolder } from "./run-storage.js";

/** Above `pid_max` on every supported platform: `kill(pid, 0)` reports ESRCH, so
 *  the lock is unambiguously stale. A recently exited child would risk pid reuse. */
const DEAD_PID = 2147483646;

/** A stored run, locked as `lock` says; returns its id. */
function storedRun(lock?: SeedRunOptions["lock"], state: Partial<PersistedRun> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "run-lock-"));
  const runId = state.runId ?? basename(dir);
  forgetRun(runId);
  seedRun({ schemaVersion: 2, runId, name: "p", pipeline: "p", steps: [], ...state }, { cwd: dir, logDir: dir, lock });
  return runId;
}

test("claimRun: claims a free run and records the owning pid", () => {
  const runId = storedRun();

  expect(claimRun(runId)).toEqual({ ok: true, acquired: true });
  expect(runLockPid(runId)).toBe(process.pid);
  expect(runLockHolder(runId)).toBe(null);
});

test("claimRun: re-claiming a run we already hold succeeds without taking it again", () => {
  const runId = storedRun();
  claimRun(runId);

  // `--run` claims the run, then the same process reaches the lock again.
  expect(claimRun(runId)).toEqual({ ok: true, acquired: false });
  expect(runLockPid(runId)).toBe(process.pid);
});

test("claimRun: refuses a run held by a live foreign process", () => {
  const runId = storedRun({ pid: process.ppid });

  expect(claimRun(runId)).toEqual({ ok: false, acquired: false, holder: process.ppid });
  expect(runLockHolder(runId)).toBe(process.ppid);
  expect(runLockPid(runId)).toBe(process.ppid);
});

test("claimRun: reclaims a stale lock left by a dead process", () => {
  const runId = storedRun({ pid: DEAD_PID });

  expect(runLockHolder(runId)).toBe(null);
  expect(claimRun(runId).ok).toBe(true);
  expect(runLockPid(runId)).toBe(process.pid);
});

// pid reuse alone, no race: a lock left by a dead process whose pid this one now
// holds must not pass for ours, or the run stays unclaimed for another runner.
test("claimRun: a stale lock carrying our own recycled pid is claimed, not mistaken for ours", () => {
  const runId = storedRun({ pid: process.pid, nonce: "a-previous-incarnation" });

  expect(runLockHolder(runId)).toBe(null);
  expect(claimRun(runId)).toEqual({ ok: true, acquired: true });
});

// The runner that wrote the lock died and an unrelated process inherited its pid:
// the recorded start token (here a real one, of another process) no longer
// matches, so the lock must not read as held.
test("claimRun: a lock whose pid was recycled by an unrelated live process is reclaimed", () => {
  const sleeper = spawn("sleep", ["30"]);
  try {
    const runId = storedRun({ pid: sleeper.pid!, pidStart: processStartToken(process.pid) });

    expect(runLockHolder(runId)).toBe(null);
    expect(claimRun(runId).ok).toBe(true);
    expect(runLockPid(runId)).toBe(process.pid);
  } finally {
    sleeper.kill();
  }
});

test("claimRun: a run that is not stored cannot be claimed", () => {
  forgetRun("run-lock-ghost");
  expect(() => claimRun("run-lock-ghost")).toThrow("not in the runs database");
});

test("releaseRun: removes only our own lock, and never throws", () => {
  const foreign = storedRun({ pid: process.ppid });
  releaseRun(foreign);
  expect(runLockPid(foreign)).toBe(process.ppid);

  const ours = storedRun();
  claimRun(ours);
  releaseRun(ours);
  expect(runLockPid(ours)).toBeNull();
  expect(() => releaseRun("run-lock-ghost")).not.toThrow();
});

test("claimRun: concurrent runners reclaiming the same stale lock, one winner", async () => {
  const runId = storedRun({ pid: DEAD_PID });

  // Reading the dead holder, probing it and writing the new one happen in one
  // `BEGIN IMMEDIATE` transaction: of the processes observing that dead pid,
  // exactly one may claim the run. The children start together to land in that window.
  const scriptDir = mkdtempSync(join(tmpdir(), "run-lock-child-"));
  const script = join(scriptDir, "claim.ts");
  writeFileSync(
    script,
    `import { claimRun } from ${JSON.stringify(join(import.meta.dir, "run-storage.ts"))};\n` +
      "const startAt = Number(process.argv[3]);\n" +
      "while (Date.now() < startAt) {}\n" +
      "process.stdout.write(claimRun(process.argv[2]).ok ? '1' : '0');\n" +
      // A winner that exits right away leaves a lock whose owner is dead, which the
      // next claimant legitimately reclaims. Outliving its siblings is what makes
      // this a race over one run rather than a sequence of stale reclaims.
      "while (Date.now() < startAt + 1500) {}\n",
  );

  const startAt = Date.now() + 750;
  // `env` passed explicitly: the suite's database lives under the `$PIPELINE_HOME`
  // the preload set, which a spawned child does not inherit otherwise.
  const children = Array.from({ length: 8 }, () =>
    Bun.spawn(["bun", script, runId, String(startAt)], { stdout: "pipe", stderr: "pipe", env: process.env }),
  );
  const claims = await Promise.all(
    children.map(async (child) => {
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(await child.exited).toBe(0);
      expect(err).toBe("");
      return out;
    }),
  );

  expect(claims.filter((claim) => claim === "1")).toHaveLength(1);
  // The single winner is the pid the lock names: no runner writes a run it does
  // not own, and none is left believing it owns one.
  expect(children.map((child) => child.pid)).toContain(runLockPid(runId)!);
}, 30_000);

// ---------------------------------------------------------------------------
// isRunHeld: a composed child is held through the run that composed it
// ---------------------------------------------------------------------------

/** root (PROJ-1) → mid (PROJ-1-01, another work item) → leaf: a feature run
 *  composing a story run, which composes a lot. None of the children took a lock. */
function composition(rootLock?: SeedRunOptions["lock"], midLock?: SeedRunOptions["lock"]) {
  const suffix = basename(mkdtempSync(join(tmpdir(), "run-held-")));
  const root = storedRun(rootLock, { runId: `root-${suffix}`, ticket: "PROJ-1" });
  const mid = storedRun(midLock, { runId: `mid-${suffix}`, ticket: "PROJ-1-01", parentRunId: root, rootRunId: root });
  const leaf = storedRun(undefined, {
    runId: `leaf-${suffix}`,
    ticket: "PROJ-1-01",
    parentRunId: mid,
    rootRunId: root,
  });
  return { root, mid, leaf };
}

test("isRunHeld: a child is held while the runner of its root lives, across work items", () => {
  expect(isRunHeld(composition().leaf)).toBe(false);
  expect(isRunHeld(composition({ pid: process.ppid }).leaf)).toBe(true);
  expect(isRunHeld(composition({ pid: DEAD_PID }).leaf)).toBe(false);
});

test("isRunHeld: a child resumed directly holds its own lock, and so its own children", () => {
  const { mid, leaf } = composition(undefined, { pid: process.ppid });

  expect(isRunHeld(mid)).toBe(true);
  expect(isRunHeld(leaf)).toBe(true);
});

test("isRunHeld: this process's own lock does not count as held by another runner", () => {
  expect(isRunHeld(composition("self").leaf)).toBe(false);
});

test("isRunHeld: a parent that is gone holds nothing, and a lineage that loops back on itself ends", () => {
  const { root, leaf } = composition({ pid: process.ppid });
  forgetRun(root);
  expect(isRunHeld(leaf)).toBe(false);

  const loop = storedRun(undefined, { runId: `loop-${basename(mkdtempSync(join(tmpdir(), "run-held-")))}` });
  storedRun(undefined, { runId: loop, parentRunId: loop });
  expect(isRunHeld(loop)).toBe(false);
});
