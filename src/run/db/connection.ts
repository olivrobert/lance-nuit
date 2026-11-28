//
// Opening and closing connections to the global runs SQLite database.
//
// No module-level connection cache or singleton is kept: callers open a
// connection explicitly via `openRunsDb` or scope it with `withRunsDb`.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { userKitDir } from "../../shared/env/kit-paths.js";
import { assertCompatibleSchemaVersion, migrateRunsDb } from "./schema.js";

export const LANCENUIT_DB_ENV = "LANCENUIT_DB";
export const RUNS_DB_FILENAME = "runs.sqlite";
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
export const SIGNAL_BUSY_TIMEOUT_MS = 500;

// Process-wide setting: once a signal handler asks for it, every later connection
// of this process waits briefly, so Ctrl+C never hangs on another writer's lock.
let processBusyTimeoutMs: number | undefined;

/** Shorten the busy timeout of every connection this process opens from now on. */
export function applySignalBusyTimeout(): void {
  processBusyTimeoutMs = SIGNAL_BUSY_TIMEOUT_MS;
}

export interface OpenRunsDbOptions {
  readonly path?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly busyTimeoutMs?: number;
  readonly readonly?: boolean;
}

/**
 * Resolve the SQLite database path according to precedence:
 * 1. Explicit `options.path` (`":memory:"` kept as-is)
 * 2. `$LANCENUIT_DB` environment override (`":memory:"` kept as-is)
 * 3. `join(userKitDir(env), "runs.sqlite")` (respecting `$PIPELINE_HOME`)
 */
export function resolveRunsDbPath(options: { path?: string; env?: NodeJS.ProcessEnv } = {}): string | null {
  const explicit = options.path?.trim();
  if (explicit) {
    return explicit === ":memory:" ? ":memory:" : resolve(explicit);
  }

  const env = options.env ?? process.env;
  const envOverride = env[LANCENUIT_DB_ENV]?.trim();
  if (envOverride) {
    return envOverride === ":memory:" ? ":memory:" : resolve(envOverride);
  }

  const kitDir = userKitDir(env);
  return kitDir ? join(kitDir, RUNS_DB_FILENAME) : null;
}

const WAL_RETRY_PAUSE_MS = 10;

function isBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_BUSY");
}

/** SQLite answers the journal mode switch `SQLITE_BUSY` at once, without its busy
 *  handler, while another connection opens the same file: it is retried here
 *  within the same timeout. */
function enableWal(db: Database, busyTimeoutMs: number): void {
  const deadline = Date.now() + busyTimeoutMs;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) throw error;
      Bun.sleepSync(WAL_RETRY_PAUSE_MS);
    }
  }
}

/**
 * Open a configured SQLite connection to the runs database.
 *
 * Applies `busy_timeout`, `foreign_keys = ON`, and (for writable file-backed
 * databases) `journal_mode = WAL` and `synchronous = NORMAL`. Runs additive
 * migrations when writable, or checks version compatibility when `readonly`.
 */
export function openRunsDb(options: OpenRunsDbOptions = {}): Database {
  const dbPath = resolveRunsDbPath(options);
  if (!dbPath) {
    throw new Error(
      "Unable to resolve runs database path: set LANCENUIT_DB or PIPELINE_HOME, or ensure a home directory is available.",
    );
  }

  const readonly = options.readonly ?? false;
  const isMemory = dbPath === ":memory:";
  const busyTimeoutMs = Math.max(
    0,
    Math.trunc(options.busyTimeoutMs ?? processBusyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS),
  );

  if (!readonly && !isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath, readonly ? { readonly: true } : { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("PRAGMA foreign_keys = ON");

    if (!readonly && !isMemory) {
      enableWal(db, busyTimeoutMs);
      db.exec("PRAGMA synchronous = NORMAL");
    }

    if (readonly) {
      assertCompatibleSchemaVersion(db);
    } else {
      migrateRunsDb(db);
    }

    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Open a runs database connection for the duration of `fn`, always closing it afterward.
 */
export function withRunsDb<T>(options: OpenRunsDbOptions, fn: (db: Database) => T): T {
  const db = openRunsDb(options);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
