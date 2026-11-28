//
// Entry of the SQLite runs storage foundation: connection lifecycle, additive
// schema migrations, canonical project root resolution, and SQLite-backed
// persistence adapters. Code outside `src/run/db/` imports this file only
// (`module-run-db-entry-only` in `.dependency-cruiser.cjs`).

export {
  applySignalBusyTimeout,
  DEFAULT_BUSY_TIMEOUT_MS,
  LANCENUIT_DB_ENV,
  type OpenRunsDbOptions,
  openRunsDb,
  RUNS_DB_FILENAME,
  resolveRunsDbPath,
  SIGNAL_BUSY_TIMEOUT_MS,
  withRunsDb,
} from "./connection.js";
export type { ProjectRemap } from "./project-remap.js";
export { cachedProjectRoot, resolveProjectRoot } from "./project-root.js";
export {
  type BundleRun,
  type BundleScan,
  bundleMetrics,
  exportRunsBundle,
  importBundleRun,
  importRunsBundle,
  judgeBundleRun,
  judgeBundleScan,
  MAX_RUNS_BUNDLE_BYTES,
  parseRunsBundle,
  type RunsBundle,
  RunsBundleError,
  type RunsBundleImport,
  remapRunsBundle,
  serializeRunsBundle,
} from "./runs-bundle.js";
export {
  backupRunsDb,
  type LatestConflict,
  type LockHolderAlive,
  previewRunsPurge,
  purgeRuns,
  type RebindOutcome,
  rebindProjectRoot,
  type RunsPurge,
  type RunsPurgeCriteria,
} from "./runs-maintenance.js";
export {
  ancestorRunLocks,
  appendRunEventRows,
  claimRunLock,
  clearRunClosure,
  deleteRun,
  importRunEventRows,
  insertNewRun,
  listRunRows,
  markLatest,
  type RunEventRow,
  type RunEventWrite,
  type RunLockClaim,
  type RunLockHolder,
  type RunLockRow,
  type RunRow,
  type RunRowClosure,
  type RunRowFilter,
  type RunRowMetrics,
  type RunRowWrite,
  type RunUpsertMode,
  readLatestRunRow,
  readRunEventRows,
  readRunLock,
  readRunRow,
  readRunRowByLogDir,
  releaseRunLock,
  setRunClosure,
  setRunGitInfo,
  setRunOrigin,
  upsertRun,
} from "./runs-table.js";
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
  writeStoredScan,
} from "./sqlite-scan-store.js";
