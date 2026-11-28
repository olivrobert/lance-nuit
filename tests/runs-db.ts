//
// Test helper: put a run in the runs database the way the runner would have left
// it, and read one back. The database is the suite's (`$PIPELINE_HOME/runs.sqlite`,
// see `isolate-kit-home.ts`); runs are told apart by the project of their `cwd`,
// so each test uses its own temporary directory.

import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
  appendRunEventRows,
  cachedProjectRoot,
  claimRunLock,
  deleteRun,
  markLatest,
  type RunLockHolder,
  type RunRow,
  type RunRowClosure,
  readRunEventRows,
  readRunLock,
  readRunRow,
  resolveRunsDbPath,
  setRunClosure,
  setRunOrigin,
  upsertRun,
  withRunsDb,
} from "../src/run/db/index.js";
import type { RunJournalEvent } from "../src/run/journal.js";
import type { PersistedRun } from "../src/run/persisted.js";
import { parseJournalEntry } from "../src/run/record/journal-schema.js";
import { runMetrics } from "../src/run/record/run-metrics.js";
import { pipelineRunsDir, thisRunLockHolder } from "../src/run/record/stores/run-storage.js";
import { readStoredRow, SqliteRunStore, type StoredRun } from "../src/run/record/stores/sqlite-run-store.js";
import { DEFAULT_SPEC_PATH } from "../src/shared/env/tickets.js";
import type { PipelineContext } from "../src/shared/language/context.js";

export interface SeedRunOptions {
  /** Project directory the run belongs to (its project root is resolved from it). */
  cwd: string;
  /** Work-items directory relative to `cwd`; defaults to the kit's. */
  specPath?: string;
  /** Log directory recorded on the row; defaults to `<ticket>/runs/<pipeline>/<runId>` under `cwd`. */
  logDir?: string;
  /** Create the log directory on disk (default true). */
  createLogDir?: boolean;
  /** Make the run its pipeline's `latest`. */
  latest?: boolean;
  /** Lock the run: `"self"` for this test process (re-entrant), or another holder. */
  lock?: "self" | { pid: number; pidStart?: string | null; nonce?: string };
  closure?: RunRowClosure;
  /** Journal events, appended in order (`seq` from 1). */
  events?: readonly (RunJournalEvent | Record<string, unknown>)[];
  origin?: string;
  historyOnly?: boolean;
  /** Stored `state_json` as is, instead of `state` serialized: a damaged snapshot
   *  (valid JSON, since the generated columns of `runs` refuse anything else). */
  rawState?: string;
}

export interface SeededRun {
  runId: string;
  logDir: string;
}

function lockHolderOf(lock: NonNullable<SeedRunOptions["lock"]>): RunLockHolder {
  if (lock === "self") return thisRunLockHolder();
  return { pid: lock.pid, pidStart: lock.pidStart ?? null, nonce: lock.nonce ?? `seed-${lock.pid}` };
}

/** Store `state` as a run of the project at `options.cwd`. `state.runId` is required. */
export function seedRun(state: PersistedRun, options: SeedRunOptions): SeededRun {
  const runId = state.runId;
  if (!runId) throw new Error("seedRun requires state.runId");
  const context = { cwd: options.cwd, config: { specPath: options.specPath ?? DEFAULT_SPEC_PATH } } as PipelineContext;
  const logDir = options.logDir ?? join(pipelineRunsDir(state.pipeline, state.ticket, context), runId);
  if (options.createLogDir !== false) mkdirSync(logDir, { recursive: true });
  const projectRoot = cachedProjectRoot(options.cwd);
  withRunsDb({}, (db) =>
    db.transaction(() => {
      upsertRun(
        db,
        {
          runId,
          projectRoot,
          projectName: basename(projectRoot) || projectRoot,
          stateJson: options.rawState ?? JSON.stringify(state),
          logDir,
          historyOnly: options.historyOnly ?? false,
          ...(options.rawState === undefined ? { metrics: runMetrics(state) } : {}),
        },
        "replace",
      );
      if (options.latest) markLatest(db, runId);
      if (options.lock) claimRunLock(db, runId, lockHolderOf(options.lock), () => false);
      if (options.closure) setRunClosure(db, runId, options.closure);
      if (options.origin !== undefined) setRunOrigin(db, runId, options.origin);
      if (options.events && options.events.length > 0) {
        appendRunEventRows(
          db,
          runId,
          options.events.map((event) => ({
            ts: String(event.ts ?? new Date().toISOString()),
            type: String(event.type),
            payloadJson: JSON.stringify(event),
          })),
        );
      }
    })(),
  );
  return { runId, logDir };
}

/** Remove a run and its journal and lock. The database is shared by the whole
 *  suite: a test that reuses a fixed run id starts from no row with this. */
export function forgetRun(runId: string): void {
  withRunsDb({}, (db) => deleteRun(db, runId));
}

/** The row of a run, by id or log directory, every column, or `null`. */
export function readRunRowOf(runIdOrDir: string): RunRow | null {
  return withRunsDb({}, (db) => readRunRow(db, runIdOf(runIdOrDir)));
}

/** The stored run (snapshot, log dir, latest, closure), by id or log directory, or `null` when absent or invalid. */
export function readStoredRun(runIdOrDir: string): StoredRun | null {
  const row = readRunRowOf(runIdOrDir);
  if (!row) return null;
  const read = readStoredRow(row);
  return read.kind === "valid" ? read.run : null;
}

/** A run id, or the id of the run whose log directory is `runIdOrDir`. */
function runIdOf(runIdOrDir: string): string {
  if (!runIdOrDir.includes("/")) return runIdOrDir;
  return new SqliteRunStore().runIdAt(runIdOrDir) ?? basename(runIdOrDir);
}

/** The run `latest` selects for `pipeline` (and `ticket`) in the project of `cwd`, or `null`. */
export function readLatestStoredRun(cwd: string, pipeline: string, ticket?: string): StoredRun | null {
  const read = new SqliteRunStore({ cwd }).readLatest(pipeline, ticket);
  return read?.kind === "valid" ? read.run : null;
}

/** Path of the suite's runs database: hand it to a spawned runner as `LANCENUIT_DB`
 *  so the test reads what the runner wrote. */
export function suiteRunsDbPath(): string {
  const path = resolveRunsDbPath();
  if (!path) throw new Error("no runs database path for the suite");
  return path;
}

/** The stored snapshot of a run, by id or log directory, or `null`. */
export function readRunState(runIdOrDir: string): PersistedRun | null {
  return readStoredRun(runIdOf(runIdOrDir))?.state ?? null;
}

/** The stored `state_json` of a run, by id or log directory, parsed as is; throws when absent. */
export function readRunJson(runIdOrDir: string): any {
  const row = readRunRowOf(runIdOrDir);
  if (!row) throw new Error(`no stored run for ${runIdOrDir}`);
  return JSON.parse(row.stateJson);
}

/** Contracted journal events of a run, by id or log directory, in order. */
export function readStoredEvents(runIdOrDir: string): RunJournalEvent[] {
  return withRunsDb({}, (db) => readRunEventRows(db, runIdOf(runIdOrDir))).flatMap((row) => {
    const entry = parseJournalEntry(JSON.parse(row.payloadJson));
    return entry?.kind === "known" ? [entry.event] : [];
  });
}

/** pid holding the run lock of a run, by id or log directory, or `null`. */
export function runLockPid(runIdOrDir: string): number | null {
  return withRunsDb({}, (db) => readRunLock(db, runIdOf(runIdOrDir)))?.pid ?? null;
}
