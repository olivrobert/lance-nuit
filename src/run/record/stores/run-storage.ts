//
// Where runs live and who holds them. A run's snapshot, journal, `latest`
// selection and single-writer lock are rows of the global runs database; its
// logs and live feed stay on disk, in the directory its row names (`log_dir`):
//
//   <ticket>/runs/<pipeline>/<runId>/
//
// This file is the one place that knows that layout and the selection rules:
// code outside the run record asks for a run by intention (the latest run, the
// run a `--run` names, who holds it), never by joining these names itself.

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { kitPath, TICKETLESS_RUNS_DIR } from "../../../shared/env/kit-layout.js";
import { defaultIsAlive, processStartToken } from "../../../shared/env/lock.js";
import { DEFAULT_SPEC_PATH, resolveTicketDir } from "../../../shared/env/tickets.js";
import { isLogicalSegment } from "../../../shared/language/artifact-ports.js";
import type { PipelineContext } from "../../../shared/language/context.js";
import { errorMessage } from "../../../shared/lib/errors.js";
import { log } from "../../../shared/runtime/logging.js";
import {
  ancestorRunLocks,
  claimRunLock,
  listRunRows,
  markLatest,
  type RunLockHolder,
  type RunLockRow,
  type RunRowFilter,
  readRunLock,
  releaseRunLock,
  resolveRunsDbPath,
  setRunOrigin,
  withRunsDb,
} from "../../db/index.js";
import type { RunJournalEvent } from "../../journal.js";
import type { RunStateStore } from "../../storage-ports.js";
import { runMetrics } from "../run-metrics.js";
import { isPersistedRunResumable } from "../run-predicates.js";
import { describeRunSnapshotProblem, type InvalidRunSnapshotDiagnostic } from "../run-snapshot.js";
import { readStoredRow, SqliteRunStore, type SqliteRunStoreOptions, type StoredRun } from "./sqlite-run-store.js";

export const RUNS_DIRECTORY = "runs";

function safePipelineName(name: string): string {
  if (!isLogicalSegment(name)) throw new Error(`Invalid pipeline name: ${name}`);
  return name;
}

/** Readable identity with explicit UTC, milliseconds, and collision-resistant suffix. */
export function createRunId(pipelineName: string, now = new Date(), uuid = randomUUID()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "");
  return `${stamp}-${safePipelineName(pipelineName)}-${uuid.replace(/-/g, "").slice(0, 6)}`;
}

/** A fresh run id under `pipelineDir`, suffixed when a directory already holds it. */
export function allocateRunId(pipelineDir: string, pipelineName: string): string {
  const base = createRunId(pipelineName);
  let runId = base;
  let collision = 1;
  while (existsSync(join(pipelineDir, runId))) runId = `${base}-${collision++}`;
  return runId;
}

export function baseRunsDir(ticket?: string, context?: PipelineContext): string {
  return runsDirAt(runsLocationOf(context), ticket);
}

/** Where a project keeps its runs. A reader without a pipeline context (the
 *  dashboard) builds it from the project it lists. */
export interface RunsLocation {
  cwd: string;
  specPath: string;
}

export function runsLocationOf(context?: PipelineContext): RunsLocation {
  return { cwd: context?.cwd ?? process.cwd(), specPath: context?.config.specPath ?? DEFAULT_SPEC_PATH };
}

function runsDirAt({ cwd, specPath }: RunsLocation, ticket?: string): string {
  if (ticket) return join(cwd, specPath, resolveTicketDir(ticket, specPath, cwd), RUNS_DIRECTORY);
  return kitPath(cwd, TICKETLESS_RUNS_DIR);
}

export function pipelineRunsDir(pipelineName: string, ticket?: string, context?: PipelineContext): string {
  return join(baseRunsDir(ticket, context), safePipelineName(pipelineName));
}

/** The log directory of a new run, created under a fresh id: its basename is the run id. */
export function allocateRunDir(pipelineName: string, ticket?: string, context?: PipelineContext): string {
  const pipelineDir = pipelineRunsDir(pipelineName, ticket, context);
  mkdirSync(pipelineDir, { recursive: true });
  const dir = join(pipelineDir, allocateRunId(pipelineDir, pipelineName));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The runs store the runner writes through: every save records the run's figures. */
export function runStore(options: SqliteRunStoreOptions = {}): SqliteRunStore {
  return new SqliteRunStore({ ...options, metrics: runMetrics });
}

/** Where a store outside the run record reads and writes; the figures are the record's. */
export type RunStateStoreOptions = Omit<SqliteRunStoreOptions, "metrics">;

/** `runStore` as code outside the run record holds it: the port, nothing more. */
export function createRunStateStore(options: RunStateStoreOptions = {}): RunStateStore {
  return runStore(options);
}

/** The store of the runs of the project at `location`. */
export function runStoreAt(location: RunsLocation): SqliteRunStore {
  return runStore({ cwd: location.cwd });
}

/** Run `fn` in one write transaction of the runs database. */
export function inRunsTransaction<T>(fn: (db: Database) => T): T {
  return withRunsDb({}, (db) => db.transaction(() => fn(db)).immediate());
}

/** One nonce per process incarnation: a lock carrying our pid without it was
 *  left by a dead process whose pid this one recycled. */
const RUN_LOCK_NONCE = randomUUID();

export function thisRunLockHolder(): RunLockHolder {
  return { pid: process.pid, pidStart: processStartToken(process.pid), nonce: RUN_LOCK_NONCE };
}

function isLiveForeignHolder(lock: RunLockRow): boolean {
  return lock.pid !== process.pid && defaultIsAlive(lock.pid, lock.pidStart ?? undefined);
}

/** Claim result. `acquired` records whether this call took the lock, so a failed
 *  selection releases only the lock it took rather than a re-entrant one. */
export type RunClaim = { ok: true; acquired: boolean } | { ok: false; acquired: false; holder: number };

/**
 * Single-writer guard of a run. Without it two runner processes can both resume
 * the same run and interleave snapshot and journal writes. A dead holder is
 * reclaimed, so no explicit release is needed; the reclaim happens in one
 * `BEGIN IMMEDIATE` transaction, so two runners seeing the same dead holder
 * cannot both win.
 */
export function claimRun(runId: string): RunClaim {
  const claim = withRunsDb({}, (db) =>
    claimRunLock(db, runId, thisRunLockHolder(), (pid, pidStart) => defaultIsAlive(pid, pidStart ?? undefined)),
  );
  switch (claim.kind) {
    case "acquired":
      return { ok: true, acquired: true };
    case "reentrant":
      return { ok: true, acquired: false };
    case "held":
      return { ok: false, acquired: false, holder: claim.holder.pid };
    case "missing":
      throw new Error(`Run ${runId} is not in the runs database.`);
  }
}

/** Release a run lock only when this process still owns it. Best effort: this is
 * called while unwinding a failed selection, and a release that throws would
 * replace the real diagnosis with a database error. */
export function releaseRun(runId: string): void {
  try {
    withRunsDb({}, (db) => releaseRunLock(db, runId, thisRunLockHolder()));
  } catch (error) {
    log.warn(`Could not release the lock of run ${runId}: ${errorMessage(error)}`);
  }
}

/** pid of a LIVE foreign process holding the run lock, `null` otherwise (no
 *  lock, a stale lock, or our own). Read-only: it never claims. */
export function runLockHolder(runId: string): number | null {
  return withRunsDb({}, (db) => runLockHolderIn(db, runId));
}

/** `runLockHolder` on a connection the caller already holds, inside its transaction. */
export function runLockHolderIn(db: Database, runId: string): number | null {
  const lock = readRunLock(db, runId);
  return lock && isLiveForeignHolder(lock) ? lock.pid : null;
}

/**
 * Whether a live process other than this one holds the run.
 *
 * A composed child never takes a lock of its own: it runs inside the process of
 * the run that composed it. Its holder is that run's, and so on up to the root;
 * its own lock is asked too, because a child resumed directly with `--run`
 * takes it.
 */
export function isRunHeld(runId: string): boolean {
  return withRunsDb({}, (db) => ancestorRunLocks(db, runId)).some(isLiveForeignHolder);
}

/** Record who started or resumed the run; `false` when the run is not stored. */
export function recordOriginOf(runId: string, origin: string, env?: NodeJS.ProcessEnv): boolean {
  return withRunsDb({ env }, (db) => setRunOrigin(db, runId, origin));
}

/** A stored run with what a reader outside its project needs beside it. */
export interface RecordedRow {
  stored: StoredRun;
  origin: string | null;
  parentRunId: string | null;
  /** A live process other than this one holds the run or an ancestor. */
  held: boolean;
  events: RunJournalEvent[];
}

/** Runs of every project matching `filter`, most recently updated first, read
 *  on one connection; a row whose snapshot is unreadable is left out. Reading
 *  never creates the database: a machine that never ran anything has no runs. */
export function listRecordedRows(filter: Pick<RunRowFilter, "runId" | "origin">): RecordedRow[] {
  const path = resolveRunsDbPath();
  if (!path || (path !== ":memory:" && !existsSync(path))) return [];
  return withRunsDb({ path, readonly: path !== ":memory:" }, (db) => {
    const journal = new SqliteRunStore({ db });
    return listRunRows(db, filter).flatMap((row) => {
      const read = readStoredRow(row);
      if (read.kind !== "valid") return [];
      return [
        {
          stored: read.run,
          origin: row.origin,
          parentRunId: row.parentRunId,
          held: ancestorRunLocks(db, row.runId).some(isLiveForeignHolder),
          events: journal.read(row.runId),
        },
      ];
    });
  });
}

/** The work item whose `runs/<pipeline>/<runId>` holds `logDir`, if any. */
export function workItemDirOfLogDir(logDir: string): string | undefined {
  const runsDir = dirname(dirname(logDir));
  return logDir !== "" && basename(runsDir) === RUNS_DIRECTORY ? dirname(runsDir) : undefined;
}

/** Make `runId` the run the next invocation of its pipeline selects. */
export function markLatestRun(runId: string): void {
  withRunsDb({}, (db) => markLatest(db, runId));
}

export function selectedSnapshotError(diagnostic: InvalidRunSnapshotDiagnostic): Error {
  return new Error(
    `Cannot resume selected snapshot ${diagnostic.path}: it ${describeRunSnapshotProblem(diagnostic)}. ` +
      `Inspect or restore the run, or use --fresh to start a new run.`,
  );
}

/** The `latest` run of the pipeline, read strictly: none selected is `null`, a
 *  damaged snapshot is an error. */
export function resolveLatestRun(pipelineName: string, ticket?: string, context?: PipelineContext): StoredRun | null {
  const read = runStoreAt(runsLocationOf(context)).readLatest(pipelineName, ticket);
  if (!read) return null;
  if (read.kind !== "valid") throw selectedSnapshotError(read);
  return read.run;
}

/**
 * Would this invocation resume `latest` rather than create a new run?
 *
 * Read-only on purpose: the clean-tree guard needs the answer BEFORE any run
 * exists. The run lock does not change the answer: a resumable `latest` held by
 * a live runner makes the opening fail rather than start a new run, so the guard
 * must not run first and report a dirty tree instead.
 */
export function wouldResumeLatest(
  pipelineName: string,
  ticket?: string,
  fresh?: boolean,
  context?: PipelineContext,
): boolean {
  if (fresh) return false;
  const latest = resolveLatestRun(pipelineName, ticket, context);
  return !!latest && isPersistedRunResumable(latest.state);
}

/**
 * pid of a live runner already holding the run the next invocation would resume,
 * or `null`. A damaged selection reads as no holder: the run that resolves it
 * reports it, with its remedy.
 */
export function latestRunHolder(pipelineName: string, ticket?: string, context?: PipelineContext): number | null {
  try {
    const latest = resolveLatestRun(pipelineName, ticket, context);
    return latest ? runLockHolder(latest.runId) : null;
  } catch {
    // The damage is reported where the run is resolved.
    return null;
  }
}

/** What an opening without an explicit run resumes or creates. */
export type RunSelection =
  | { kind: "resume"; run: StoredRun; dir: string; acquiredRunLock: boolean }
  | { kind: "new"; dir: string };

/**
 * Resume `latest` when it is resumable and nobody holds it; otherwise allocate a
 * new run directory. The new run takes its lock and `latest` with its first save.
 */
export function resolveRunSelection(
  pipelineName: string,
  ticket: string | undefined,
  fresh: boolean | undefined,
  context?: PipelineContext,
): RunSelection {
  if (!fresh) {
    const latest = resolveLatestRun(pipelineName, ticket, context);
    if (latest && isPersistedRunResumable(latest.state)) {
      const claim = claimRun(latest.runId);
      if (!claim.ok) {
        // Starting over here would replay work already done and paid for, and
        // reset the spend accounting, while the held run is intact: the operator decides.
        throw new Error(
          `Run ${latest.runId} is held by another runner process (pid ${claim.holder}).` +
            ` Wait for it to finish and rerun, select another run with --run <runId>,` +
            ` or start a new run with --fresh.`,
        );
      }
      const dir = latest.logDir || join(pipelineRunsDir(pipelineName, ticket, context), latest.runId);
      // `clean --logs-only` may have removed the directory of a run still resumable.
      mkdirSync(dir, { recursive: true });
      return { kind: "resume", run: latest, dir, acquiredRunLock: claim.acquired };
    }
  }
  return { kind: "new", dir: allocateRunDir(pipelineName, ticket, context) };
}
