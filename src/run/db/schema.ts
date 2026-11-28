//
// Schema definition and additive migrations for the global runs SQLite database.
//
// Versioning is tracked via `PRAGMA user_version`. Opening a database created by
// a newer version fails closed with `FutureSchemaVersionError` so a dev checkout
// or older binary never corrupts a newer schema.

import type { Database } from "bun:sqlite";

export const SUPPORTED_SCHEMA_VERSION = 1;

export class FutureSchemaVersionError extends Error {
  readonly foundVersion: number;

  readonly supportedVersion: number;

  constructor(foundVersion: number, supportedVersion: number = SUPPORTED_SCHEMA_VERSION) {
    super(
      `Unsupported runs database schema version ${foundVersion} (this version supports up to version ${supportedVersion}). Upgrade lance-nuit or point LANCENUIT_DB to a separate database.`,
    );
    this.name = "FutureSchemaVersionError";
    this.foundVersion = foundVersion;
    this.supportedVersion = supportedVersion;
  }
}

const V1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS runs (
    run_id                TEXT PRIMARY KEY,
    project_root          TEXT NOT NULL,
    project_name          TEXT NOT NULL,

    state_json            TEXT NOT NULL,
    history_only          INTEGER NOT NULL DEFAULT 0 CHECK (history_only IN (0, 1)),

    ticket                TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.ticket')) STORED,
    pipeline              TEXT GENERATED ALWAYS AS (COALESCE(json_extract(state_json, '$.pipeline'), '')) STORED,
    parent_run_id         TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.parentRunId')) STORED,
    root_run_id           TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.rootRunId')) STORED,
    forked_from           TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.forkedFrom')) STORED,
    superseded_by         TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.supersededBy')) STORED,
    status                TEXT GENERATED ALWAYS AS (COALESCE(json_extract(state_json, '$.status'), 'UNKNOWN')) STORED,
    created_at            TEXT GENERATED ALWAYS AS (COALESCE(json_extract(state_json, '$.createdAt'), '')) STORED,
    updated_at            TEXT GENERATED ALWAYS AS (COALESCE(json_extract(state_json, '$.updatedAt'), json_extract(state_json, '$.createdAt'), '')) STORED,
    worktree              INTEGER GENERATED ALWAYS AS (CASE WHEN json_extract(state_json, '$.worktree') = 1 THEN 1 ELSE 0 END) STORED,
    fail_phase            TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.outcome.phase')) STORED,
    fail_kind             TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.outcome.failKind')) STORED,
    fail_cause            TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.outcome.failCause')) STORED,
    stop_kind             TEXT GENERATED ALWAYS AS (json_extract(state_json, '$.outcome.stopKind')) STORED,

    is_latest             INTEGER NOT NULL DEFAULT 0 CHECK (is_latest IN (0, 1)),
    branch                TEXT,
    commit_sha            TEXT,
    origin                TEXT,
    log_dir               TEXT,

    cost_usd              REAL,
    cost_estimated        INTEGER NOT NULL DEFAULT 0,
    cost_unknown          INTEGER NOT NULL DEFAULT 0,
    duration_ms           INTEGER,
    tokens_input          INTEGER,
    tokens_output         INTEGER,
    tokens_cache_read     INTEGER,
    tokens_cache_write    INTEGER,

    closed_at             TEXT,
    closed_by             TEXT,
    closed_run_updated_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_latest
    ON runs (project_root, COALESCE(ticket, ''), pipeline)
    WHERE is_latest = 1`,
  `CREATE INDEX IF NOT EXISTS idx_runs_project_ticket
    ON runs (project_root, ticket, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_status_updated
    ON runs (status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_parent
    ON runs (parent_run_id)
    WHERE parent_run_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_runs_origin
    ON runs (origin)
    WHERE origin IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS run_events (
    run_id       TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    seq          INTEGER NOT NULL,
    ts           TEXT NOT NULL,
    type         TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS run_locks (
    run_id      TEXT PRIMARY KEY REFERENCES runs(run_id) ON DELETE CASCADE,
    pid         INTEGER NOT NULL,
    pid_start   TEXT,
    nonce       TEXT NOT NULL,
    acquired_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS scans (
    scan_id      TEXT PRIMARY KEY,
    project_root TEXT NOT NULL,
    project_name TEXT NOT NULL,
    pipeline     TEXT NOT NULL,
    provider     TEXT,
    queue        TEXT,
    limit_count  INTEGER,
    started_at   TEXT NOT NULL,
    finished_at  TEXT,
    abort_phase  TEXT,
    abort_reason TEXT,
    record_json  TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS scan_tickets (
    scan_id     TEXT NOT NULL REFERENCES scans(scan_id) ON DELETE CASCADE,
    position    INTEGER NOT NULL,
    ticket      TEXT NOT NULL,
    state       TEXT NOT NULL,
    outcome     TEXT,
    run_id      TEXT,
    started_at  TEXT,
    finished_at TEXT,
    PRIMARY KEY (scan_id, ticket)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_scans_project
    ON scans (project_root, started_at DESC)`,
];

function readSchemaVersion(db: Database): number {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  return row?.user_version ?? 0;
}

/**
 * Verify that the database schema version is not newer than what this binary supports.
 * Throws `FutureSchemaVersionError` when `PRAGMA user_version > SUPPORTED_SCHEMA_VERSION`.
 */
export function assertCompatibleSchemaVersion(db: Database): number {
  const version = readSchemaVersion(db);
  if (version > SUPPORTED_SCHEMA_VERSION) {
    throw new FutureSchemaVersionError(version, SUPPORTED_SCHEMA_VERSION);
  }
  return version;
}

/**
 * Apply all pending additive migrations up to `SUPPORTED_SCHEMA_VERSION`.
 * Safe to call repeatedly and concurrently across processes.
 */
export function migrateRunsDb(db: Database): void {
  const currentVersion = assertCompatibleSchemaVersion(db);
  if (currentVersion >= SUPPORTED_SCHEMA_VERSION) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    const lockedVersion = assertCompatibleSchemaVersion(db);
    if (lockedVersion < 1) {
      for (const statement of V1_SCHEMA_STATEMENTS) {
        db.exec(statement);
      }
      db.exec("PRAGMA user_version = 1");
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Rollback may fail if SQLite already rolled back the transaction; preserve the original error.
    }
    throw error;
  }
}
