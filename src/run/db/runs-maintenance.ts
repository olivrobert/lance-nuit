//
// Operating the runs database as a whole: a hot backup, the rebinding of a
// moved project, and the purge of old finished runs. Each write runs in one
// `BEGIN IMMEDIATE` transaction, the lock a runner takes to claim a run, so it
// never interleaves with a runner resuming one.

import type { Database } from "bun:sqlite";
import {
  orderRemaps,
  type ProjectPlacement,
  type ProjectRemap,
  projectNameOf,
  remapPath,
  remapPlacement,
} from "./project-remap.js";
import {
  countRunEvents,
  deleteRun,
  listRunLineageRows,
  listRunLocks,
  type RunLineageRow,
  type RunLockRow,
  relocateRun,
} from "./runs-table.js";
import { deleteScan, listScanPlacements, relocateScan, type ScanPlacementRow } from "./sqlite-scan-store.js";

/** Whether a lock holder still runs, as `claimRunLock` asks it. */
export type LockHolderAlive = (pid: number, pidStart: string | null) => boolean;

/** A consistent copy of the database, WAL included, written to `target`; SQLite
 *  refuses a target that already exists and is not empty. */
export function backupRunsDb(db: Database, target: string): void {
  db.query("VACUUM INTO ?").run(target);
}

function liveLockedRuns(locks: readonly RunLockRow[], isAlive: LockHolderAlive): Set<string> {
  return new Set(locks.filter((lock) => isAlive(lock.pid, lock.pidStart)).map((lock) => lock.runId));
}

export interface LatestConflict {
  readonly ticket: string | null;
  readonly pipeline: string;
  readonly projectRoot: string;
}

export type RebindOutcome =
  | { readonly kind: "rebound"; readonly runs: number; readonly scans: number }
  | { readonly kind: "conflict"; readonly conflicts: readonly LatestConflict[] }
  | { readonly kind: "held"; readonly runIds: readonly string[] };

interface MovingRun {
  readonly runId: string;
  readonly ticket: string | null;
  readonly pipeline: string;
  readonly isLatest: boolean;
  readonly placement: ProjectPlacement;
  readonly stateJson: string;
}

function snapshotCwd(stateJson: string): string | undefined {
  try {
    const cwd = (JSON.parse(stateJson) as { cwd?: unknown }).cwd;
    return typeof cwd === "string" ? cwd : undefined;
  } catch {
    // A snapshot the database cannot parse keeps its text; only its columns move.
    return undefined;
  }
}

function movingRuns(db: Database, from: string): MovingRun[] {
  return db
    .query<
      {
        run_id: string;
        project_root: string;
        project_name: string;
        log_dir: string | null;
        state_json: string;
        ticket: string | null;
        pipeline: string;
        is_latest: number;
      },
      [string]
    >(
      `SELECT run_id, project_root, project_name, log_dir, state_json, ticket, pipeline, is_latest FROM runs
       WHERE project_root = ?1 OR substr(project_root, 1, length(?1) + 1) = ?1 || '/'`,
    )
    .all(from)
    .map((raw) => ({
      runId: raw.run_id,
      ticket: raw.ticket,
      pipeline: raw.pipeline,
      isLatest: raw.is_latest === 1,
      stateJson: raw.state_json,
      placement: {
        projectRoot: raw.project_root,
        projectName: raw.project_name,
        logDir: raw.log_dir,
        cwd: snapshotCwd(raw.state_json),
      },
    }));
}

/** The `latest` runs of the moved project that a run already selected under its
 *  new root would collide with: the database keeps one per (project, work item, pipeline). */
function latestConflicts(
  db: Database,
  moving: readonly MovingRun[],
  ordered: readonly ProjectRemap[],
): LatestConflict[] {
  const movingIds = new Set(moving.map((run) => run.runId));
  const occupied = db.query<{ run_id: string }, [string, string, string]>(
    `SELECT run_id FROM runs
     WHERE is_latest = 1 AND project_root = ? AND COALESCE(ticket, '') = ? AND pipeline = ?`,
  );
  const conflicts: LatestConflict[] = [];
  for (const run of moving) {
    if (!run.isLatest) continue;
    const projectRoot = remapPlacement(run.placement, ordered).projectRoot;
    const holders = occupied.all(projectRoot, run.ticket ?? "", run.pipeline);
    if (holders.some((holder) => !movingIds.has(holder.run_id))) {
      conflicts.push({ ticket: run.ticket, pipeline: run.pipeline, projectRoot });
    }
  }
  return conflicts;
}

function movedState(run: MovingRun, movedCwd: string | undefined): string {
  if (movedCwd === run.placement.cwd) return run.stateJson;
  return JSON.stringify({ ...(JSON.parse(run.stateJson) as object), cwd: movedCwd });
}

function moveRuns(db: Database, moving: readonly MovingRun[], ordered: readonly ProjectRemap[]): void {
  for (const run of moving) {
    const placed = remapPlacement(run.placement, ordered);
    relocateRun(db, run.runId, {
      projectRoot: placed.projectRoot,
      projectName: placed.projectName,
      logDir: placed.logDir,
      stateJson: movedState(run, placed.cwd),
    });
  }
}

function moveScans(db: Database, ordered: readonly ProjectRemap[]): number {
  let moved = 0;
  for (const scan of listScanPlacements(db)) {
    const projectRoot = remapPath(scan.projectRoot, ordered);
    if (projectRoot === null) continue;
    relocateScan(db, scan.scanId, projectRoot, projectNameOf(projectRoot));
    moved += 1;
  }
  return moved;
}

/**
 * Move the runs and scans of the project at `remap.from`, nested projects
 * included, under `remap.to`, by the rule `import-runs --remap-project` applies.
 * All or nothing. Refused while a live runner holds one of the runs, since it
 * would save it back under the old root; a second call finds nothing left to move.
 */
export function rebindProjectRoot(db: Database, remap: ProjectRemap, isAlive: LockHolderAlive): RebindOutcome {
  const ordered = orderRemaps([remap]);
  return db
    .transaction((): RebindOutcome => {
      const moving = movingRuns(db, remap.from);
      const live = liveLockedRuns(listRunLocks(db), isAlive);
      const held = moving.filter((run) => live.has(run.runId)).map((run) => run.runId);
      if (held.length > 0) return { kind: "held", runIds: held };
      const conflicts = latestConflicts(db, moving, ordered);
      if (conflicts.length > 0) return { kind: "conflict", conflicts };
      moveRuns(db, moving, ordered);
      return { kind: "rebound", runs: moving.length, scans: moveScans(db, ordered) };
    })
    .immediate();
}

export interface RunsPurgeCriteria {
  /** Statuses a run may be purged in; a run in any other keeps its whole tree. */
  readonly statuses: readonly string[];
  /** Every run of a tree, and a scan, must have been updated before this instant (ms). */
  readonly beforeMs: number;
  /** Canonical roots the purge is limited to; absent covers every project. */
  readonly projectRoots?: readonly string[];
  /** Limits the purge to the projects this predicate finds gone from the disk. */
  readonly projectGone?: (projectRoot: string) => boolean;
  readonly isAlive: LockHolderAlive;
}

export interface RunsPurge {
  readonly runs: number;
  readonly events: number;
  readonly scans: number;
  /** Roots of the projects that lose runs, sorted. */
  readonly projectRoots: readonly string[];
  /** Log directories of the purged runs, for the caller to remove from the disk. */
  readonly logDirs: readonly { readonly runId: string; readonly logDir: string }[];
}

interface PurgePlan {
  readonly runs: readonly RunLineageRow[];
  readonly scanIds: readonly string[];
}

function inProjectScope(projectRoot: string, criteria: RunsPurgeCriteria): boolean {
  if (criteria.projectRoots && !criteria.projectRoots.includes(projectRoot)) return false;
  return criteria.projectGone === undefined || criteria.projectGone(projectRoot);
}

/** An instant the purge can compare; an unreadable one is never old enough. */
function endedBefore(instant: string | null, beforeMs: number): boolean {
  if (!instant) return false;
  const ms = Date.parse(instant);
  return Number.isFinite(ms) && ms < beforeMs;
}

/** Composed runs grouped under the run at the top of their lineage; a run whose
 *  parent is gone heads its own tree. */
function runTrees(rows: readonly RunLineageRow[]): RunLineageRow[][] {
  const byId = new Map(rows.map((row) => [row.runId, row]));
  const trees = new Map<string, RunLineageRow[]>();
  for (const row of rows) {
    const seen = new Set<string>();
    let top = row;
    while (top.parentRunId !== null && !seen.has(top.runId)) {
      seen.add(top.runId);
      const parent = byId.get(top.parentRunId);
      if (!parent) break;
      top = parent;
    }
    trees.set(top.runId, [...(trees.get(top.runId) ?? []), row]);
  }
  return [...trees.values()];
}

function isPurgeableRun(row: RunLineageRow, criteria: RunsPurgeCriteria, live: ReadonlySet<string>): boolean {
  return (
    criteria.statuses.includes(row.status) && !live.has(row.runId) && endedBefore(row.updatedAt, criteria.beforeMs)
  );
}

/** A scan still running, or one whose runner died before finishing it, is kept. */
function purgeableScans(scans: readonly ScanPlacementRow[], criteria: RunsPurgeCriteria): string[] {
  return scans
    .filter((scan) => endedBefore(scan.finishedAt, criteria.beforeMs) && inProjectScope(scan.projectRoot, criteria))
    .map((scan) => scan.scanId);
}

/** Whole trees only, so no kept run loses its parent or a child. */
function planRunsPurge(db: Database, criteria: RunsPurgeCriteria): PurgePlan {
  const live = liveLockedRuns(listRunLocks(db), criteria.isAlive);
  const runs = runTrees(listRunLineageRows(db))
    .filter((tree) => tree.every((row) => inProjectScope(row.projectRoot, criteria)))
    .filter((tree) => tree.every((row) => isPurgeableRun(row, criteria, live)))
    .flat();
  return { runs, scanIds: purgeableScans(listScanPlacements(db), criteria) };
}

function reportOf(db: Database, plan: PurgePlan): RunsPurge {
  return {
    runs: plan.runs.length,
    events: plan.runs.reduce((total, run) => total + countRunEvents(db, run.runId), 0),
    scans: plan.scanIds.length,
    projectRoots: [...new Set(plan.runs.map((run) => run.projectRoot))].sort(),
    logDirs: plan.runs.flatMap((run) => (run.logDir ? [{ runId: run.runId, logDir: run.logDir }] : [])),
  };
}

/** What `purgeRuns` would remove, without writing: `db` may be read-only. */
export function previewRunsPurge(db: Database, criteria: RunsPurgeCriteria): RunsPurge {
  return reportOf(db, planRunsPurge(db, criteria));
}

/**
 * Remove the finished runs and scans the criteria select, journals and locks
 * with them, then hand the freed WAL back to the disk. The plan is computed and
 * applied in one transaction, so a run claimed meanwhile is never removed.
 */
export function purgeRuns(db: Database, criteria: RunsPurgeCriteria): RunsPurge {
  const purge = db
    .transaction((): RunsPurge => {
      const plan = planRunsPurge(db, criteria);
      const report = reportOf(db, plan);
      for (const run of plan.runs) deleteRun(db, run.runId);
      for (const scanId of plan.scanIds) deleteScan(db, scanId);
      return report;
    })
    .immediate();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return purge;
}
