//
// A human closure of a run: "this ticket was finished by hand, stop showing it".
//
// It lives in its own file beside `state.json` rather than inside it, so the
// snapshot — the source of truth for resuming — keeps the status the runner gave
// it. A closure never turns a FAIL into a PASS; it only says nobody is waiting
// on that FAIL any more.
//
// A closure is bound to the snapshot it was taken on through `runUpdatedAt`: the
// moment the runner writes that snapshot again (a rerun, an approval and rerun),
// the closure no longer describes the run and readers ignore it. Nothing has to
// remember to delete it.

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../shared/lib/atomic-write.js";
import type { PersistedRun } from "../persisted.js";

export const CLOSURE_FILE = "closure.json";

export interface RunClosure {
  schemaVersion: 1;
  closedAt: string;
  /** Who closed it, as `decisionActor()` resolved it. */
  closedBy: string;
  /** `updatedAt` of the snapshot at closing time: the closure applies to that
   *  snapshot only. */
  runUpdatedAt: string;
}

function isClosure(value: unknown): value is RunClosure {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === 1 &&
    typeof record.closedAt === "string" &&
    typeof record.closedBy === "string" &&
    typeof record.runUpdatedAt === "string"
  );
}

/** The closure of a run directory; `undefined` when absent or unreadable. */
export function readClosureAt(runDir: string): RunClosure | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(runDir, CLOSURE_FILE), "utf-8"));
  } catch {
    // Absent or not JSON: the run is not closed.
    return undefined;
  }
  return isClosure(parsed) ? parsed : undefined;
}

/** True while the snapshot is still the one the closure was taken on. */
export function isClosureCurrent(closure: RunClosure, state: PersistedRun): boolean {
  return (state.updatedAt ?? state.createdAt) === closure.runUpdatedAt;
}

/** Build the closure of `state`, taken now by `actor`. */
export function closureOf(state: PersistedRun, actor: string, now: Date = new Date()): RunClosure {
  return {
    schemaVersion: 1,
    closedAt: now.toISOString(),
    closedBy: actor,
    runUpdatedAt: state.updatedAt ?? state.createdAt ?? "",
  };
}

export function writeClosureAt(runDir: string, closure: RunClosure): void {
  const path = join(runDir, CLOSURE_FILE);
  writeFileAtomic(path, `${JSON.stringify(closure, null, 2)}\n`);
}

export function removeClosureAt(runDir: string): void {
  rmSync(join(runDir, CLOSURE_FILE), { force: true });
}

/** Run handle accepted by closure operations. */
export interface ClosableRun {
  readonly logDir: string;
  readonly state: PersistedRun;
}

/** Record a human closure on `run` by `actor`, returning the written closure. */
export function closeRun(run: ClosableRun, actor: string, now: Date = new Date()): RunClosure {
  const closure = closureOf(run.state, actor, now);
  writeClosureAt(run.logDir, closure);
  return closure;
}

/** Remove any human closure on `run`. Returns `true` if a closure existed and was removed. */
export function reopenRun(run: Pick<ClosableRun, "logDir">): boolean {
  if (!readClosureAt(run.logDir)) return false;
  removeClosureAt(run.logDir);
  return true;
}
