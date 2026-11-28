//
// The runs bundle (`lance-nuit.runs-bundle`, version 1): the JSON a machine
// exports and another imports, never the SQLite file itself. This module owns the
// format and its SQL, nothing else: the bundle comes from an untrusted machine,
// so every field is judged here before a row is written, and the import never
// lets a bundle regress what the host already holds.

import type { Database } from "bun:sqlite";
import { basename, isAbsolute, normalize } from "node:path";
import { z } from "zod";
import { isLogicalSegment } from "../../shared/language/artifact-ports.js";
import {
  importRunEventRows,
  listRunRows,
  markLatest,
  type RunRow,
  type RunRowMetrics,
  readRunEventRows,
  upsertRun,
} from "./runs-table.js";
import { listScans, type StoredScan, scanRecordSchema, writeStoredScan } from "./sqlite-scan-store.js";

export const RUNS_BUNDLE_FORMAT = "lance-nuit.runs-bundle";
export const RUNS_BUNDLE_VERSION = 1;
/** Far above a night of runs with their journals, far below what would exhaust memory. */
export const MAX_RUNS_BUNDLE_BYTES = 256 * 1024 * 1024;

export class RunsBundleError extends Error {}

const logicalId = z.string().refine(isLogicalSegment, "must be a safe logical identifier");
// Same grammar as a ticket on the command line: readers join it into paths.
const ticketId = z.string().regex(/^[\w-]+(\/[\w-]+)*$/, "must be a work-item identifier");
const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) => isAbsolute(path) && normalize(path) === path, "must be a normalized absolute path");
const instant = z.string().refine((value) => Number.isFinite(Date.parse(value)), "must be an ISO instant");
const count = z.number().int().nonnegative().nullable();

const metricsSchema = z.strictObject({
  costUsd: z.number().nonnegative().nullable(),
  costEstimated: z.boolean(),
  costUnknown: z.boolean(),
  durationMs: count,
  tokens: z.strictObject({ input: count, output: count, cacheRead: count, cacheWrite: count }).nullable(),
});

const closureSchema = z.strictObject({ closedAt: z.string(), closedBy: z.string().max(256), runUpdatedAt: z.string() });

/** Only what the database derives columns from is judged here; the snapshot's
 *  own schema belongs to the run record. */
const stateSchema = z.looseObject({
  runId: logicalId,
  pipeline: logicalId,
  ticket: ticketId.or(z.literal("")).optional(),
  parentRunId: z.string().max(256).optional(),
  rootRunId: z.string().max(256).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  cwd: absolutePath.optional(),
  steps: z.array(z.unknown()),
});

const eventSchema = z.strictObject({
  seq: z.number().int().positive(),
  event: z.looseObject({ ts: z.string(), type: z.string().min(1).max(128), runId: logicalId.optional() }),
});

const runSchema = z
  .strictObject({
    runId: logicalId,
    projectRoot: absolutePath,
    projectName: z.string().min(1).max(255),
    historyOnly: z.boolean(),
    state: stateSchema,
    isLatest: z.boolean(),
    logDir: absolutePath.nullable(),
    origin: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/)
      .nullable(),
    branch: z.string().max(512).nullable(),
    commitSha: z.string().max(128).nullable(),
    closure: closureSchema.nullable(),
    metrics: metricsSchema,
    events: z.array(eventSchema),
  })
  .refine((run) => run.state.runId === run.runId, "state.runId must equal runId")
  .refine(
    (run) => run.events.every(({ event }) => event.runId === undefined || event.runId === run.runId),
    "every event must belong to its run",
  );

const scanSchema = z.strictObject({
  scanId: logicalId,
  projectRoot: absolutePath,
  projectName: z.string().min(1).max(255),
  record: scanRecordSchema,
});

const bundleSchema = z
  .strictObject({
    format: z.literal(RUNS_BUNDLE_FORMAT),
    version: z.literal(RUNS_BUNDLE_VERSION),
    exportedAt: instant,
    runs: z.array(runSchema),
    scans: z.array(scanSchema),
  })
  .refine((bundle) => new Set(bundle.runs.map((run) => run.runId)).size === bundle.runs.length, "duplicate runId")
  .refine(
    (bundle) => new Set(bundle.scans.map((scan) => scan.scanId)).size === bundle.scans.length,
    "duplicate scanId",
  );

export type RunsBundle = z.infer<typeof bundleSchema>;
export type BundleRun = z.infer<typeof runSchema>;
export type BundleRunMetrics = z.infer<typeof metricsSchema>;
export type BundleScan = StoredScan;

/** Judge a bundle text; throws `RunsBundleError` naming the first problem. */
export function parseRunsBundle(text: string): RunsBundle {
  if (text.length > MAX_RUNS_BUNDLE_BYTES) {
    throw new RunsBundleError(`bundle larger than ${MAX_RUNS_BUNDLE_BYTES} bytes`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RunsBundleError("bundle is not valid JSON");
  }
  const result = bundleSchema.safeParse(raw);
  if (!result.success) throw new RunsBundleError(`invalid runs bundle: ${z.prettifyError(result.error)}`);
  return result.data;
}

/** Judge one run built outside a bundle (the import of the former run files)
 *  by the same rules; the problem is the reason to leave it out. */
export function judgeBundleRun(value: unknown): { readonly run: BundleRun } | { readonly problem: string } {
  const result = runSchema.safeParse(value);
  return result.success ? { run: result.data } : { problem: z.prettifyError(result.error) };
}

export function judgeBundleScan(value: unknown): { readonly scan: BundleScan } | { readonly problem: string } {
  const result = scanSchema.safeParse(value);
  return result.success ? { scan: result.data } : { problem: z.prettifyError(result.error) };
}

export function serializeRunsBundle(bundle: RunsBundle): string {
  return `${JSON.stringify(bundle)}\n`;
}

export interface ProjectRemap {
  readonly from: string;
  readonly to: string;
}

/** `path` moved under the first remap whose `from` contains it, or `null`. */
function remapPath(path: string, remaps: readonly ProjectRemap[]): string | null {
  for (const { from, to } of remaps) {
    if (path === from) return to;
    if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
  }
  return null;
}

function projectNameOf(root: string): string {
  return basename(root) || root;
}

/** Move the runs and scans of a project exported elsewhere under its root on this host. */
export function remapRunsBundle(bundle: RunsBundle, remaps: readonly ProjectRemap[]): RunsBundle {
  if (remaps.length === 0) return bundle;
  // Longest `from` first, so a nested project is not captured by its parent.
  const ordered = [...remaps].sort((a, b) => b.from.length - a.from.length);
  return {
    ...bundle,
    runs: bundle.runs.map((run) => {
      const projectRoot = remapPath(run.projectRoot, ordered);
      const logDir = run.logDir === null ? null : (remapPath(run.logDir, ordered) ?? run.logDir);
      const cwd = run.state.cwd === undefined ? undefined : remapPath(run.state.cwd, ordered);
      return {
        ...run,
        ...(projectRoot !== null ? { projectRoot, projectName: projectNameOf(projectRoot) } : {}),
        logDir,
        state: cwd ? { ...run.state, cwd } : run.state,
      };
    }),
    scans: bundle.scans.map((scan) => {
      const projectRoot = remapPath(scan.projectRoot, ordered);
      return projectRoot === null ? scan : { ...scan, projectRoot, projectName: projectNameOf(projectRoot) };
    }),
  };
}

export interface RunsBundleExportOptions {
  /** Canonical project roots; absent exports every project. */
  readonly projectRoots?: readonly string[];
  /** Keep the runs updated, and the scans active, at or after this instant. */
  readonly since?: string;
  readonly exportedAt?: string;
}

/** The bundle's shape of the figures a row keeps beside its snapshot. */
export function bundleMetrics(metrics: RunRowMetrics): BundleRunMetrics {
  const counts = [metrics.tokensInput, metrics.tokensOutput, metrics.tokensCacheRead, metrics.tokensCacheWrite];
  return {
    costUsd: metrics.costUsd,
    costEstimated: metrics.costEstimated,
    costUnknown: metrics.costUnknown,
    durationMs: metrics.durationMs,
    tokens: counts.every((value) => value === null)
      ? null
      : {
          input: metrics.tokensInput,
          output: metrics.tokensOutput,
          cacheRead: metrics.tokensCacheRead,
          cacheWrite: metrics.tokensCacheWrite,
        },
  };
}

function toRowMetrics(metrics: BundleRunMetrics): RunRowMetrics {
  return {
    costUsd: metrics.costUsd,
    costEstimated: metrics.costEstimated,
    costUnknown: metrics.costUnknown,
    durationMs: metrics.durationMs,
    tokensInput: metrics.tokens?.input ?? null,
    tokensOutput: metrics.tokens?.output ?? null,
    tokensCacheRead: metrics.tokens?.cacheRead ?? null,
    tokensCacheWrite: metrics.tokens?.cacheWrite ?? null,
  };
}

function exportedEvents(db: Database, runId: string): BundleRun["events"] {
  const events: BundleRun["events"] = [];
  for (const row of readRunEventRows(db, runId)) {
    try {
      events.push({ seq: row.seq, event: JSON.parse(row.payloadJson) });
    } catch {
      // A payload the database cannot hand back as JSON is not exported rather than failing the bundle.
    }
  }
  return events;
}

function exportedRun(db: Database, row: RunRow): BundleRun {
  return {
    runId: row.runId,
    projectRoot: row.projectRoot,
    projectName: row.projectName,
    historyOnly: row.historyOnly,
    state: JSON.parse(row.stateJson),
    isLatest: row.isLatest,
    logDir: row.logDir,
    origin: row.origin,
    branch: row.branch,
    commitSha: row.commitSha,
    closure: row.closure,
    metrics: bundleMetrics(row.metrics),
    events: exportedEvents(db, row.runId),
  };
}

function scanActiveSince(scan: StoredScan, since: string): boolean {
  const { startedAt, finishedAt } = scan.record;
  return finishedAt === null || finishedAt >= since || startedAt >= since;
}

export function exportRunsBundle(db: Database, options: RunsBundleExportOptions = {}): RunsBundle {
  const since = options.since === undefined ? undefined : new Date(options.since).toISOString();
  const roots = options.projectRoots ?? [undefined];
  const rows = roots.flatMap((projectRoot) =>
    listRunRows(db, { ...(projectRoot !== undefined ? { projectRoot } : {}), includeHistoryOnly: true }),
  );
  const scans = roots.flatMap((projectRoot) => listScans(db, projectRoot));
  return {
    format: RUNS_BUNDLE_FORMAT,
    version: RUNS_BUNDLE_VERSION,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    runs: rows.filter((row) => since === undefined || row.updatedAt >= since).map((row) => exportedRun(db, row)),
    scans: scans.filter((scan) => since === undefined || scanActiveSince(scan, since)),
  };
}

export type BundleRunImport =
  | { readonly kind: "inserted"; readonly events: number }
  | { readonly kind: "updated"; readonly events: number }
  | { readonly kind: "skipped" };

/**
 * An imported run takes the `latest` selection of its (project, work item,
 * pipeline) unless the run holding it there was updated strictly later: a host
 * that moved on since the export keeps the run it resumes.
 */
function selectLatestUnlessNewer(db: Database, runId: string): void {
  const newer = db
    .query(
      `SELECT 1 FROM runs AS other JOIN runs AS imported ON imported.run_id = ?1
       WHERE other.run_id <> imported.run_id AND other.is_latest = 1
         AND other.project_root = imported.project_root
         AND COALESCE(other.ticket, '') = COALESCE(imported.ticket, '')
         AND other.pipeline = imported.pipeline
         AND other.updated_at > imported.updated_at`,
    )
    .get(runId);
  if (!newer) markLatest(db, runId);
}

/**
 * Write one bundled run: a monotone upsert (a newer row on the host wins), its
 * journal with its own `seq` (`INSERT OR IGNORE`), its selection. A run the
 * host already holds in full is never replaced by a history-only one, and a
 * history-only row always gives way to a full snapshot. The journal of a run
 * the upsert skipped stays the host's.
 */
export function importBundleRun(db: Database, run: BundleRun): BundleRunImport {
  return db.transaction((): BundleRunImport => {
    const stored = db
      .query<{ history_only: number }, [string]>("SELECT history_only FROM runs WHERE run_id = ?")
      .get(run.runId);
    if (run.historyOnly && stored?.history_only === 0) return { kind: "skipped" };
    const written = upsertRun(
      db,
      {
        runId: run.runId,
        projectRoot: run.projectRoot,
        projectName: run.projectName,
        stateJson: JSON.stringify(run.state),
        logDir: run.logDir,
        historyOnly: run.historyOnly,
        metrics: toRowMetrics(run.metrics),
        // A field the exporting machine did not know leaves the host's value.
        origin: run.origin ?? undefined,
        branch: run.branch ?? undefined,
        commitSha: run.commitSha ?? undefined,
        closure: run.closure ?? undefined,
      },
      stored?.history_only === 1 && !run.historyOnly ? "replace" : "monotone",
    );
    if (!written) return { kind: "skipped" };
    if (run.isLatest && !run.historyOnly) selectLatestUnlessNewer(db, run.runId);
    const events = importRunEventRows(
      db,
      run.runId,
      run.events.map(({ seq, event }) => ({ seq, ts: event.ts, type: event.type, payloadJson: JSON.stringify(event) })),
    );
    return { kind: stored ? "updated" : "inserted", events };
  })();
}

export interface RunsBundleImport {
  readonly inserted: number;
  readonly updated: number;
  readonly skipped: number;
  readonly events: number;
  readonly scans: number;
}

/** Import a whole bundle in one transaction: it lands entirely or not at all. */
export function importRunsBundle(db: Database, bundle: Pick<RunsBundle, "runs" | "scans">): RunsBundleImport {
  return db
    .transaction((): RunsBundleImport => {
      let inserted = 0;
      let updated = 0;
      let skipped = 0;
      let events = 0;
      for (const run of bundle.runs) {
        const outcome = importBundleRun(db, run);
        if (outcome.kind === "skipped") {
          skipped += 1;
          continue;
        }
        if (outcome.kind === "inserted") inserted += 1;
        else updated += 1;
        events += outcome.events;
      }
      for (const scan of bundle.scans) writeStoredScan(db, scan);
      return { inserted, updated, skipped, events, scans: bundle.scans.length };
    })
    .immediate();
}
