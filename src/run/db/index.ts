//
// Entry of the SQLite runs storage foundation: connection lifecycle, additive
// schema migrations, canonical project root resolution, and SQLite-backed
// persistence adapters. Code outside `src/run/db/` imports this file only
// (`module-run-db-entry-only` in `.dependency-cruiser.cjs`).

export {
  DEFAULT_BUSY_TIMEOUT_MS,
  LANCENUIT_DB_ENV,
  type OpenRunsDbOptions,
  openRunsDb,
  RUNS_DB_FILENAME,
  resolveRunsDbPath,
  SIGNAL_BUSY_TIMEOUT_MS,
  withRunsDb,
} from "./connection.js";
export { resolveProjectRoot } from "./project-root.js";
export {
  assertCompatibleSchemaVersion,
  FutureSchemaVersionError,
  migrateRunsDb,
  SUPPORTED_SCHEMA_VERSION,
} from "./schema.js";
export {
  listScans,
  readScanRecord,
  SqliteScanStore,
  type SqliteScanStoreOptions,
  type StoredScan,
} from "./sqlite-scan-store.js";
