//
// SQLite adapter of the run snapshot and journal ports, over the global runs
// database. One row per run: its snapshot (`state_json`), the figures computed
// from it at every save, and where its logs live (`log_dir`). The SQL itself
// belongs to `run/db/runs-table.ts`; this adapter decides what a row holds and
// turns rows back into snapshots and journal entries.
//
// The figures come in as `metrics` (`runMetrics`, wired by `runStore`):
// computing them reads the cost ledger, which itself saves runs through this
// store, so importing it here would close a cycle.
//
// No connection is kept: each operation opens one (`withRunsDb`), unless the
// caller hands its own (`db`, kept by the caller).

import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { PipelineContext } from "../../../shared/language/context.js";
import { errorMessage } from "../../../shared/lib/errors.js";
import {
  appendRunEventRows,
  cachedProjectRoot,
  insertNewRun,
  listRunRows,
  type RunLockHolder,
  type RunRow,
  type RunRowFilter,
  type RunRowMetrics,
  type RunRowWrite,
  readLatestRunRow,
  readRunEventRows,
  readRunRow,
  readRunRowByLogDir,
  upsertRun,
  withRunsDb,
} from "../../db/index.js";
import type { JournalEntry, RunJournalCounts, RunJournalEvent } from "../../journal.js";
import type { PersistedRun } from "../../persisted.js";
import type { RunEventStore, RunStateSnapshot, RunStateStore } from "../../storage-ports.js";
import type { RunClosure } from "../closure.js";
import { parseJournalEntry } from "../journal-schema.js";
import { diagnoseRunSnapshotText, type InvalidRunSnapshotDiagnostic, type RunSnapshot } from "../run-snapshot.js";

export interface SqliteRunStoreOptions {
  /** Directory of the project the runs belong to; defaults to the context's, else the process's. */
  cwd?: string;
  context?: PipelineContext;
  ticket?: string;
  pipeline?: string;
  /** A connection the caller owns and closes; each operation opens its own otherwise. */
  db?: Database;
  env?: NodeJS.ProcessEnv;
  /** Figures stored beside each saved snapshot; absent, a save keeps the stored ones. */
  metrics?: (run: PersistedRun) => RunRowMetrics;
}

/** A stored run with the facts its row keeps beside the snapshot. */
export interface StoredRun {
  runId: string;
  projectRoot: string;
  /** Absolute directory of the run's logs and feed; empty for a row without one. */
  logDir: string;
  isLatest: boolean;
  closure?: RunClosure;
  state: RunSnapshot;
}

export type StoredRunRead = { kind: "valid"; run: StoredRun } | InvalidRunSnapshotDiagnostic;

/** What the run's row is called in diagnostics, where a file path used to be. */
export function storedRunLabel(runId: string): string {
  return `run ${runId} (runs database)`;
}

/** Logs are reached through a symlink inside a worktree; the row must outlive
 *  `worktree clean`, so it names the target. */
function physicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Not created yet: the lexical absolute path is the one the run will use.
    return resolve(path);
  }
}

function closureOfRow(row: RunRow): RunClosure | undefined {
  return row.closure ? { schemaVersion: 1, ...row.closure } : undefined;
}

export function readStoredRow(row: RunRow): StoredRunRead {
  const diagnostic = diagnoseRunSnapshotText(row.stateJson, storedRunLabel(row.runId));
  if (diagnostic.kind !== "valid") return diagnostic;
  const closure = closureOfRow(row);
  return {
    kind: "valid",
    run: {
      runId: row.runId,
      projectRoot: row.projectRoot,
      logDir: row.logDir ?? "",
      isLatest: row.isLatest,
      ...(closure ? { closure } : {}),
      state: diagnostic.snapshot,
    },
  };
}

function validStored(row: RunRow | null): StoredRun | null {
  if (!row) return null;
  const read = readStoredRow(row);
  return read.kind === "valid" ? read.run : null;
}

function journalOf(payloads: readonly string[]): RunJournalCounts & { entries: JournalEntry[] } {
  const entries: JournalEntry[] = [];
  let skipped = 0;
  let invalid = 0;
  let unknown = 0;
  for (const payload of payloads) {
    let raw: unknown;
    try {
      raw = JSON.parse(payload);
    } catch {
      // A payload the database kept but JSON refuses is counted, never fatal.
      skipped += 1;
      continue;
    }
    const entry = parseJournalEntry(raw);
    if (entry === null) {
      skipped += 1;
      continue;
    }
    entries.push(entry);
    if (entry.kind === "invalid") invalid += 1;
    else if (entry.kind === "unknown") unknown += 1;
  }
  return { entries, skipped, invalid, unknown };
}

export interface NewRunPlacement {
  /** The single-writer lock taken in the same transaction. */
  lock?: RunLockHolder;
  /** The run becomes its pipeline's `latest`. */
  latest: boolean;
}

export class SqliteRunStore implements RunStateStore, RunEventStore {
  private readonly cwd: string;

  private readonly ticket?: string;

  private readonly db?: Database;

  private readonly env?: NodeJS.ProcessEnv;

  private readonly metrics?: (run: PersistedRun) => RunRowMetrics;

  private appendFailureReported = false;

  constructor(options: SqliteRunStoreOptions = {}) {
    this.cwd = options.cwd ?? options.context?.cwd ?? process.cwd();
    this.ticket = options.ticket ?? options.context?.ticket;
    this.db = options.db;
    this.env = options.env;
    this.metrics = options.metrics;
  }

  get projectRoot(): string {
    return cachedProjectRoot(this.cwd);
  }

  private use<T>(fn: (db: Database) => T): T {
    if (this.db) return fn(this.db);
    return withRunsDb({ env: this.env }, fn);
  }

  private rowOf(run: PersistedRun, logDir: string | null): RunRowWrite {
    if (!run.runId) throw new Error("SqliteRunStore requires run.runId");
    const projectRoot = this.projectRoot;
    return {
      runId: run.runId,
      projectRoot,
      projectName: basename(projectRoot) || projectRoot,
      stateJson: JSON.stringify(run),
      logDir: logDir === null ? null : physicalPath(logDir),
      ...(this.metrics ? { metrics: this.metrics(run) } : {}),
    };
  }

  load(runId: string): PersistedRun | null {
    return this.loadStored(runId)?.state ?? null;
  }

  loadStored(runId: string): StoredRun | null {
    return validStored(this.use((db) => readRunRow(db, runId)));
  }

  /** Id of the run whose logs live in `logDir`, or `null` when no row names it. */
  runIdAt(logDir: string): string | null {
    return this.use((db) => readRunRowByLogDir(db, physicalPath(logDir)))?.runId ?? null;
  }

  /** The run's row judged strictly: `absent` when there is none. */
  readStored(runId: string): StoredRunRead {
    const row = this.use((db) => readRunRow(db, runId));
    return row ? readStoredRow(row) : { kind: "absent", path: storedRunLabel(runId) };
  }

  loadLatest(pipeline: string, ticket?: string): PersistedRun | null {
    const read = this.readLatest(pipeline, ticket ?? this.ticket);
    return read?.kind === "valid" ? read.run.state : null;
  }

  /** The `latest` run of the pipeline in this project, judged strictly; `null` when none is selected. */
  readLatest(pipeline: string, ticket?: string): StoredRunRead | null {
    const row = this.use((db) => readLatestRunRow(db, this.projectRoot, pipeline, ticket ?? null));
    return row ? readStoredRow(row) : null;
  }

  /** Valid stored runs of this project matching `filter`, most recently updated first. */
  listStored(filter: Omit<RunRowFilter, "projectRoot"> = {}): StoredRun[] {
    const rows = this.use((db) => listRunRows(db, { ...filter, projectRoot: this.projectRoot }));
    return rows.map(validStored).filter((run): run is StoredRun => run !== null);
  }

  listSnapshots(ticket?: string, context?: PipelineContext): RunStateSnapshot[] {
    const store =
      context && context.cwd !== this.cwd ? new SqliteRunStore({ ...this.options(), cwd: context.cwd }) : this;
    return store.listStored(ticket !== undefined ? { ticket } : {}).map((run) => ({
      state: run.state,
      runDir: run.logDir,
      logDir: run.logDir,
      isLatest: run.isLatest,
      ...(run.closure ? { closure: run.closure } : {}),
    }));
  }

  private options(): SqliteRunStoreOptions {
    return { cwd: this.cwd, ticket: this.ticket, db: this.db, env: this.env, metrics: this.metrics };
  }

  save(run: PersistedRun): void {
    this.saveAt(run, null);
  }

  saveWithEvents(run: PersistedRun, events: readonly RunJournalEvent[]): void {
    this.saveAt(run, null, events);
  }

  /** Save the snapshot and its events in one transaction; `logDir` is recorded
   *  when given, the stored one kept otherwise. */
  saveAt(run: PersistedRun, logDir: string | null, events: readonly RunJournalEvent[] = []): void {
    const row = this.rowOf(run, logDir);
    this.use((db) =>
      db.transaction(() => {
        upsertRun(db, row, "replace");
        appendRunEventRows(db, row.runId, events.map(eventRow));
      })(),
    );
  }

  /** First save of a new run: its row, lock, `latest` selection and first
   *  events commit together. */
  insertAt(run: PersistedRun, logDir: string, events: readonly RunJournalEvent[], placement: NewRunPlacement): void {
    const row = this.rowOf(run, logDir);
    this.use((db) =>
      db.transaction(() => {
        insertNewRun(db, row, { latest: placement.latest, ...(placement.lock ? { lock: placement.lock } : {}) });
        appendRunEventRows(db, row.runId, events.map(eventRow));
      })(),
    );
  }

  append(runId: string, event: RunJournalEvent): void {
    try {
      this.use((db) => appendRunEventRows(db, runId, [eventRow(event)]));
    } catch (error) {
      // Best effort by design: the journal is a trace and the snapshot already
      // holds the transition. Surface the first failure once.
      if (!this.appendFailureReported) {
        this.appendFailureReported = true;
        console.error(
          `[pipeline] WARNING: run journal append failed (${errorMessage(error)}); the trace is incomplete.`,
        );
      }
    }
  }

  read(runId: string): RunJournalEvent[] {
    return this.readJournal(runId).entries.flatMap((entry) => (entry.kind === "known" ? [entry.event] : []));
  }

  readJournal(runId: string): RunJournalCounts & { entries: JournalEntry[] } {
    const rows = this.use((db) => readRunEventRows(db, runId));
    return journalOf(rows.map((row) => row.payloadJson));
  }
}

function eventRow(event: RunJournalEvent): { ts: string; type: string; payloadJson: string } {
  return { ts: event.ts, type: event.type, payloadJson: JSON.stringify(event) };
}
