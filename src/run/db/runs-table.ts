//
// SQL over the `runs`, `run_events` and `run_locks` tables, and nothing else:
// no snapshot parsing, no resume policy. Every write of a `runs` row goes through
// `upsertRun` or `insertNewRun`, which own the two upsert rules — `replace` (the
// runner, the only writer of its run) and `monotone` (an import, which must never
// regress a row the host already updated past it).

import type { Database } from "bun:sqlite";

export type RunUpsertMode = "replace" | "monotone";

export interface RunRowMetrics {
  readonly costUsd: number | null;
  readonly costEstimated: boolean;
  readonly costUnknown: boolean;
  readonly durationMs: number | null;
  readonly tokensInput: number | null;
  readonly tokensOutput: number | null;
  readonly tokensCacheRead: number | null;
  readonly tokensCacheWrite: number | null;
}

export interface RunRowClosure {
  readonly closedAt: string;
  readonly closedBy: string;
  readonly runUpdatedAt: string;
}

/** A row as a writer hands it. `logDir` or `metrics` absent keep the stored ones; the optional
 *  metadata (`origin`, `branch`, `commitSha`, `closure`) is written only when
 *  given, so the runner's saves never erase what another writer set. */
export interface RunRowWrite {
  readonly runId: string;
  readonly projectRoot: string;
  readonly projectName: string;
  readonly stateJson: string;
  readonly logDir?: string | null;
  readonly historyOnly?: boolean;
  readonly metrics?: RunRowMetrics;
  readonly origin?: string | null;
  readonly branch?: string | null;
  readonly commitSha?: string | null;
  readonly closure?: RunRowClosure | null;
}

export interface RunRow {
  readonly runId: string;
  readonly projectRoot: string;
  readonly projectName: string;
  readonly stateJson: string;
  readonly historyOnly: boolean;
  readonly ticket: string | null;
  readonly pipeline: string;
  readonly parentRunId: string | null;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly isLatest: boolean;
  readonly logDir: string | null;
  readonly origin: string | null;
  readonly branch: string | null;
  readonly commitSha: string | null;
  readonly closure: RunRowClosure | null;
  readonly metrics: RunRowMetrics;
}

export interface RunLockHolder {
  readonly pid: number;
  readonly pidStart: string | null;
  readonly nonce: string;
}

export interface RunLockRow extends RunLockHolder {
  readonly runId: string;
  readonly acquiredAt: string;
}

export type RunLockClaim =
  | { readonly kind: "acquired" }
  | { readonly kind: "reentrant" }
  | { readonly kind: "held"; readonly holder: RunLockRow }
  | { readonly kind: "missing" };

export interface RunEventWrite {
  readonly ts: string;
  readonly type: string;
  readonly payloadJson: string;
}

export interface RunEventRow extends RunEventWrite {
  readonly seq: number;
}

/** `ticket` absent lists every ticket, `null` the ticketless runs only. */
export interface RunRowFilter {
  readonly projectRoot?: string;
  readonly ticket?: string | null;
  readonly pipeline?: string;
  readonly runId?: string;
  readonly origin?: string;
  readonly rootsOnly?: boolean;
  readonly includeHistoryOnly?: boolean;
}

interface RawRunRow {
  run_id: string;
  project_root: string;
  project_name: string;
  state_json: string;
  history_only: number;
  ticket: string | null;
  pipeline: string;
  parent_run_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  is_latest: number;
  log_dir: string | null;
  origin: string | null;
  branch: string | null;
  commit_sha: string | null;
  cost_usd: number | null;
  cost_estimated: number;
  cost_unknown: number;
  duration_ms: number | null;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_cache_read: number | null;
  tokens_cache_write: number | null;
  closed_at: string | null;
  closed_by: string | null;
  closed_run_updated_at: string | null;
}

const RUN_COLUMNS = `run_id, project_root, project_name, state_json, history_only, ticket, pipeline, parent_run_id,
  status, created_at, updated_at, is_latest, log_dir, origin, branch, commit_sha, cost_usd, cost_estimated,
  cost_unknown, duration_ms, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write, closed_at,
  closed_by, closed_run_updated_at`;

const EMPTY_METRICS: RunRowMetrics = {
  costUsd: null,
  costEstimated: false,
  costUnknown: false,
  durationMs: null,
  tokensInput: null,
  tokensOutput: null,
  tokensCacheRead: null,
  tokensCacheWrite: null,
};

function toRunRow(raw: RawRunRow): RunRow {
  return {
    runId: raw.run_id,
    projectRoot: raw.project_root,
    projectName: raw.project_name,
    stateJson: raw.state_json,
    historyOnly: raw.history_only === 1,
    ticket: raw.ticket,
    pipeline: raw.pipeline,
    parentRunId: raw.parent_run_id,
    status: raw.status,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    isLatest: raw.is_latest === 1,
    logDir: raw.log_dir,
    origin: raw.origin,
    branch: raw.branch,
    commitSha: raw.commit_sha,
    closure:
      raw.closed_at !== null && raw.closed_by !== null && raw.closed_run_updated_at !== null
        ? { closedAt: raw.closed_at, closedBy: raw.closed_by, runUpdatedAt: raw.closed_run_updated_at }
        : null,
    metrics: {
      costUsd: raw.cost_usd,
      costEstimated: raw.cost_estimated === 1,
      costUnknown: raw.cost_unknown === 1,
      durationMs: raw.duration_ms,
      tokensInput: raw.tokens_input,
      tokensOutput: raw.tokens_output,
      tokensCacheRead: raw.tokens_cache_read,
      tokensCacheWrite: raw.tokens_cache_write,
    },
  };
}

const METRIC_COLUMNS = [
  "cost_usd",
  "cost_estimated",
  "cost_unknown",
  "duration_ms",
  "tokens_input",
  "tokens_output",
  "tokens_cache_read",
  "tokens_cache_write",
];

/** Without `metrics`, an update keeps the stored figures. */
function upsertSql(mode: RunUpsertMode, withMetrics: boolean): string {
  const guard =
    mode === "monotone"
      ? "WHERE COALESCE(json_extract(excluded.state_json, '$.updatedAt'), json_extract(excluded.state_json, '$.createdAt'), '') >= runs.updated_at"
      : "";
  const metricUpdates = withMetrics ? METRIC_COLUMNS.map((column) => `,\n      ${column} = excluded.${column}`) : [];
  return `
    INSERT INTO runs (
      run_id, project_root, project_name, state_json, history_only, log_dir, ${METRIC_COLUMNS.join(", ")}
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      is_latest = CASE WHEN runs.project_root = excluded.project_root THEN runs.is_latest ELSE 0 END,
      project_root = excluded.project_root,
      project_name = excluded.project_name,
      state_json = excluded.state_json,
      history_only = excluded.history_only,
      log_dir = COALESCE(excluded.log_dir, runs.log_dir)${metricUpdates.join("")}
    ${guard}`;
}

function writeOptionalMetadata(db: Database, row: RunRowWrite): void {
  if (row.origin !== undefined) setRunOrigin(db, row.runId, row.origin);
  if (row.branch !== undefined || row.commitSha !== undefined) {
    setRunGitInfo(db, row.runId, { branch: row.branch, commitSha: row.commitSha });
  }
  if (row.closure === null) clearRunClosure(db, row.runId);
  else if (row.closure !== undefined) setRunClosure(db, row.runId, row.closure);
}

/** Insert or update one row; `false` when `monotone` kept a newer stored row. A
 *  row moved to another project is no longer the `latest` of anything. */
export function upsertRun(db: Database, row: RunRowWrite, mode: RunUpsertMode): boolean {
  return db.transaction(() => {
    const metrics = row.metrics ?? EMPTY_METRICS;
    const written =
      db
        .query(upsertSql(mode, row.metrics !== undefined))
        .run(
          row.runId,
          row.projectRoot,
          row.projectName,
          row.stateJson,
          row.historyOnly ? 1 : 0,
          row.logDir ?? null,
          metrics.costUsd,
          metrics.costEstimated ? 1 : 0,
          metrics.costUnknown ? 1 : 0,
          metrics.durationMs,
          metrics.tokensInput,
          metrics.tokensOutput,
          metrics.tokensCacheRead,
          metrics.tokensCacheWrite,
        ).changes > 0;
    if (written) writeOptionalMetadata(db, row);
    return written;
  })();
}

/**
 * A new run in one transaction: its row, its lock, and its `latest` selection,
 * so no reader ever sees a run that exists but is not selected, or selected but
 * free for another runner to take.
 */
export function insertNewRun(
  db: Database,
  row: RunRowWrite,
  options: { readonly lock?: RunLockHolder; readonly latest?: boolean; readonly now?: string } = {},
): void {
  db.transaction(() => {
    upsertRun(db, row, "replace");
    if (options.latest) markLatest(db, row.runId);
    if (options.lock) writeLock(db, row.runId, options.lock, options.now ?? new Date().toISOString());
  }).immediate();
}

/** Where a row lives on disk, as `db rebind` moves it. */
export interface RunRowPlacement {
  readonly projectRoot: string;
  readonly projectName: string;
  readonly logDir: string | null;
  readonly stateJson: string;
}

/** Move a row to another project root, keeping its `latest` selection: unlike
 *  `upsertRun`, the caller has checked that the new root selects nothing in its place. */
export function relocateRun(db: Database, runId: string, placement: RunRowPlacement): boolean {
  return (
    db
      .query("UPDATE runs SET project_root = ?, project_name = ?, log_dir = ?, state_json = ? WHERE run_id = ?")
      .run(placement.projectRoot, placement.projectName, placement.logDir, placement.stateJson, runId).changes > 0
  );
}

/** What a purge judges a run by, without its snapshot. */
export interface RunLineageRow {
  readonly runId: string;
  readonly parentRunId: string | null;
  readonly projectRoot: string;
  readonly status: string;
  readonly updatedAt: string;
  readonly logDir: string | null;
}

export function listRunLineageRows(db: Database): RunLineageRow[] {
  return db
    .query<
      {
        run_id: string;
        parent_run_id: string | null;
        project_root: string;
        status: string;
        updated_at: string;
        log_dir: string | null;
      },
      []
    >(
      `SELECT run_id, NULLIF(parent_run_id, '') AS parent_run_id, project_root, status, updated_at, log_dir
       FROM runs`,
    )
    .all()
    .map((raw) => ({
      runId: raw.run_id,
      parentRunId: raw.parent_run_id,
      projectRoot: raw.project_root,
      status: raw.status,
      updatedAt: raw.updated_at,
      logDir: raw.log_dir,
    }));
}

export function listRunLocks(db: Database): RunLockRow[] {
  return db
    .query<RawLockRow, []>("SELECT run_id, pid, pid_start, nonce, acquired_at FROM run_locks")
    .all()
    .map(toLockRow);
}

export function countRunEvents(db: Database, runId: string): number {
  return db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM run_events WHERE run_id = ?").get(runId)?.n ?? 0;
}

/** Remove the run with its journal and lock; `false` when there was none. */
export function deleteRun(db: Database, runId: string): boolean {
  return db.query("DELETE FROM runs WHERE run_id = ?").run(runId).changes > 0;
}

export function readRunRow(db: Database, runId: string): RunRow | null {
  const raw = db.query<RawRunRow, [string]>(`SELECT ${RUN_COLUMNS} FROM runs WHERE run_id = ?`).get(runId);
  return raw ? toRunRow(raw) : null;
}

/** The row whose `log_dir` is `logDir`, most recently updated first. */
export function readRunRowByLogDir(db: Database, logDir: string): RunRow | null {
  const raw = db
    .query<RawRunRow, [string]>(
      `SELECT ${RUN_COLUMNS} FROM runs WHERE log_dir = ? ORDER BY updated_at DESC, run_id DESC LIMIT 1`,
    )
    .get(logDir);
  return raw ? toRunRow(raw) : null;
}

/** The `latest` run of a pipeline; a `history_only` row is never a resume candidate. */
export function readLatestRunRow(
  db: Database,
  projectRoot: string,
  pipeline: string,
  ticket: string | null,
): RunRow | null {
  const raw = db
    .query<RawRunRow, [string, string, string]>(
      `SELECT ${RUN_COLUMNS} FROM runs
       WHERE project_root = ? AND COALESCE(ticket, '') = ? AND pipeline = ? AND is_latest = 1 AND history_only = 0`,
    )
    .get(projectRoot, ticket ?? "", pipeline);
  return raw ? toRunRow(raw) : null;
}

/** Rows matching `filter`, most recently updated first. */
export function listRunRows(db: Database, filter: RunRowFilter = {}): RunRow[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.projectRoot !== undefined) {
    clauses.push("project_root = ?");
    params.push(filter.projectRoot);
  }
  if (filter.ticket !== undefined) {
    clauses.push("COALESCE(ticket, '') = ?");
    params.push(filter.ticket ?? "");
  }
  if (filter.pipeline !== undefined) {
    clauses.push("pipeline = ?");
    params.push(filter.pipeline);
  }
  if (filter.runId !== undefined) {
    clauses.push("run_id = ?");
    params.push(filter.runId);
  }
  if (filter.origin !== undefined) {
    clauses.push("origin = ?");
    params.push(filter.origin);
  }
  if (filter.rootsOnly) clauses.push("(parent_run_id IS NULL OR parent_run_id = '')");
  if (!filter.includeHistoryOnly) clauses.push("history_only = 0");
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  return db
    .query<RawRunRow, string[]>(`SELECT ${RUN_COLUMNS} FROM runs ${where} ORDER BY updated_at DESC, run_id DESC`)
    .all(...params)
    .map(toRunRow);
}

/** Select `runId` as the `latest` of its (project, ticket, pipeline), unselecting the previous one. */
export function markLatest(db: Database, runId: string): boolean {
  return db.transaction(() => {
    db.query(
      `UPDATE runs SET is_latest = 0
       WHERE is_latest = 1 AND run_id <> ?1 AND (project_root, COALESCE(ticket, ''), pipeline) =
         (SELECT project_root, COALESCE(ticket, ''), pipeline FROM runs WHERE run_id = ?1)`,
    ).run(runId);
    return db.query("UPDATE runs SET is_latest = 1 WHERE run_id = ?").run(runId).changes > 0;
  })();
}

function writeLock(db: Database, runId: string, holder: RunLockHolder, now: string): void {
  db.query("INSERT OR REPLACE INTO run_locks (run_id, pid, pid_start, nonce, acquired_at) VALUES (?, ?, ?, ?, ?)").run(
    runId,
    holder.pid,
    holder.pidStart,
    holder.nonce,
    now,
  );
}

interface RawLockRow {
  run_id: string;
  pid: number;
  pid_start: string | null;
  nonce: string;
  acquired_at: string;
}

function toLockRow(raw: RawLockRow): RunLockRow {
  return { runId: raw.run_id, pid: raw.pid, pidStart: raw.pid_start, nonce: raw.nonce, acquiredAt: raw.acquired_at };
}

export function readRunLock(db: Database, runId: string): RunLockRow | null {
  const raw = db
    .query<RawLockRow, [string]>("SELECT run_id, pid, pid_start, nonce, acquired_at FROM run_locks WHERE run_id = ?")
    .get(runId);
  return raw ? toLockRow(raw) : null;
}

/**
 * Claim the single-writer lock of an existing run inside `BEGIN IMMEDIATE`, so
 * two runners reading the same dead holder cannot both reclaim it. Re-entrant on
 * `(pid, nonce)`: a lock carrying our pid but another nonce was left by a dead
 * process whose pid was recycled. `isAlive` answers for any other holder.
 */
export function claimRunLock(
  db: Database,
  runId: string,
  holder: RunLockHolder,
  isAlive: (pid: number, pidStart: string | null) => boolean,
  now: string = new Date().toISOString(),
): RunLockClaim {
  return db
    .transaction((): RunLockClaim => {
      if (!db.query("SELECT 1 FROM runs WHERE run_id = ?").get(runId)) return { kind: "missing" };
      const current = readRunLock(db, runId);
      if (current && current.pid === holder.pid && current.nonce === holder.nonce) return { kind: "reentrant" };
      if (current && current.pid !== holder.pid && isAlive(current.pid, current.pidStart)) {
        return { kind: "held", holder: current };
      }
      writeLock(db, runId, holder, now);
      return { kind: "acquired" };
    })
    .immediate();
}

/** Release the lock only when `holder` still owns it. */
export function releaseRunLock(db: Database, runId: string, holder: Pick<RunLockHolder, "pid" | "nonce">): boolean {
  return (
    db.query("DELETE FROM run_locks WHERE run_id = ? AND pid = ? AND nonce = ?").run(runId, holder.pid, holder.nonce)
      .changes > 0
  );
}

/** Locks of `runId` and of every run that composed it, nearest first. A lineage
 *  that loops back on itself ends where it repeats. */
export function ancestorRunLocks(db: Database, runId: string): RunLockRow[] {
  return db
    .query<RawLockRow & { depth: number }, [string]>(
      `WITH RECURSIVE lineage(run_id, depth) AS (
         SELECT ?, 0
         UNION
         SELECT runs.parent_run_id, lineage.depth + 1 FROM runs
         JOIN lineage ON runs.run_id = lineage.run_id
         WHERE runs.parent_run_id IS NOT NULL AND runs.parent_run_id <> '' AND lineage.depth < 64
       )
       SELECT run_locks.run_id, pid, pid_start, nonce, acquired_at, MIN(lineage.depth) AS depth
       FROM run_locks JOIN lineage ON run_locks.run_id = lineage.run_id
       GROUP BY run_locks.run_id
       ORDER BY depth`,
    )
    .all(runId)
    .map(toLockRow);
}

export function setRunClosure(db: Database, runId: string, closure: RunRowClosure): boolean {
  return (
    db
      .query("UPDATE runs SET closed_at = ?, closed_by = ?, closed_run_updated_at = ? WHERE run_id = ?")
      .run(closure.closedAt, closure.closedBy, closure.runUpdatedAt, runId).changes > 0
  );
}

/** `true` when a closure was there to remove. */
export function clearRunClosure(db: Database, runId: string): boolean {
  return (
    db
      .query(
        `UPDATE runs SET closed_at = NULL, closed_by = NULL, closed_run_updated_at = NULL
         WHERE run_id = ? AND closed_at IS NOT NULL`,
      )
      .run(runId).changes > 0
  );
}

export function setRunOrigin(db: Database, runId: string, origin: string | null): boolean {
  return db.query("UPDATE runs SET origin = ? WHERE run_id = ?").run(origin, runId).changes > 0;
}

export function setRunGitInfo(
  db: Database,
  runId: string,
  info: { readonly branch?: string | null; readonly commitSha?: string | null },
): boolean {
  return (
    db
      .query(
        `UPDATE runs SET
           branch = CASE WHEN ?1 THEN ?2 ELSE branch END,
           commit_sha = CASE WHEN ?3 THEN ?4 ELSE commit_sha END
         WHERE run_id = ?5`,
      )
      .run(
        info.branch !== undefined ? 1 : 0,
        info.branch ?? null,
        info.commitSha !== undefined ? 1 : 0,
        info.commitSha ?? null,
        runId,
      ).changes > 0
  );
}

/** Append after the last `seq` of the run, in order. */
export function appendRunEventRows(db: Database, runId: string, events: readonly RunEventWrite[]): void {
  if (events.length === 0) return;
  db.transaction(() => {
    const insert = db.query(
      `INSERT INTO run_events (run_id, seq, ts, type, payload_json)
       VALUES (?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_events WHERE run_id = ?1), ?2, ?3, ?4)`,
    );
    for (const event of events) insert.run(runId, event.ts, event.type, event.payloadJson);
  })();
}

/** Insert events with their own `seq`, ignoring the ones already stored (idempotent import). */
export function importRunEventRows(db: Database, runId: string, events: readonly RunEventRow[]): number {
  return db.transaction(() => {
    const insert = db.query(
      "INSERT OR IGNORE INTO run_events (run_id, seq, ts, type, payload_json) VALUES (?, ?, ?, ?, ?)",
    );
    let inserted = 0;
    for (const event of events) {
      inserted += insert.run(runId, event.seq, event.ts, event.type, event.payloadJson).changes;
    }
    return inserted;
  })();
}

export function readRunEventRows(db: Database, runId: string): RunEventRow[] {
  return db
    .query<{ seq: number; ts: string; type: string; payload_json: string }, [string]>(
      "SELECT seq, ts, type, payload_json FROM run_events WHERE run_id = ? ORDER BY seq",
    )
    .all(runId)
    .map((raw) => ({ seq: raw.seq, ts: raw.ts, type: raw.type, payloadJson: raw.payload_json }));
}
