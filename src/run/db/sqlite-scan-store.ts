//
// SQLite adapter for `ScanStore` (`scans` and `scan_tickets` tables).
//
// Each `SqliteScanStore` instance owns a single stable `scanId` so every
// transition of one `--scan` invocation upserts the same `scans` row and
// atomically replaces its `scan_tickets` rows within `BEGIN IMMEDIATE`.

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import type { ScanRecord, ScanTicketState } from "../scan-record.js";
import type { ScanStore } from "../storage-ports.js";
import { withRunsDb } from "./connection.js";
import { resolveProjectRoot } from "./project-root.js";

export interface SqliteScanStoreOptions {
  /** Project root used to tag stored scans. Defaults to the process cwd. */
  readonly projRoot?: string;
  /** Existing database connection to reuse (caller retains ownership). */
  readonly db?: Database;
  /** Explicit SQLite database path when `db` is not supplied. */
  readonly dbPath?: string;
  /** Environment used to resolve the default database path when `db` is not supplied. */
  readonly env?: NodeJS.ProcessEnv;
  /** Explicit scan identifier. Generated on first write when omitted. */
  readonly scanId?: string;
}

export interface StoredScan {
  readonly scanId: string;
  readonly projectRoot: string;
  readonly projectName: string;
  readonly record: ScanRecord;
}

const dispatchOutcomeKindSchema = z.enum(["fixed", "escalated", "until", "failed", "skipped"]);

const scanTicketStateSchema: z.ZodType<ScanTicketState> = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("running"), startedAt: z.string() }),
  z.object({
    state: z.literal("done"),
    startedAt: z.string(),
    finishedAt: z.string(),
    outcome: dispatchOutcomeKindSchema,
    runId: z.string().nullable(),
  }),
  z.object({ state: z.literal("deferred") }),
]);

const scanAbortSchema = z.object({
  phase: z.enum(["discovery", "between-tickets"]),
  reason: z.string(),
});

export const scanRecordSchema: z.ZodType<ScanRecord> = z.object({
  version: z.literal(1),
  pipeline: z.string(),
  provider: z.string(),
  project: z.string(),
  queue: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  limit: z.number().int().nullable(),
  discovered: z.array(z.string()).nullable(),
  tickets: z.record(z.string(), scanTicketStateSchema),
  abort: scanAbortSchema.nullable(),
});

function slug(value: string): string {
  return value.replaceAll(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function compactInstant(value: string): string {
  return slug(value.replaceAll(/[-:.]/g, "")) || "unknown";
}

function makeScanId(record: ScanRecord, shortId: string): string {
  return `${compactInstant(record.startedAt)}-${slug(record.pipeline) || "pipeline"}-${shortId}`;
}

function orderedTicketKeys(record: ScanRecord): string[] {
  const keys = Object.keys(record.tickets);
  if (record.discovered === null) return keys;

  const ordered: string[] = [];
  const seen = new Set<string>();

  for (const ticket of record.discovered) {
    if (Object.hasOwn(record.tickets, ticket) && !seen.has(ticket)) {
      ordered.push(ticket);
      seen.add(ticket);
    }
  }

  for (const ticket of keys) {
    if (!seen.has(ticket)) {
      ordered.push(ticket);
      seen.add(ticket);
    }
  }

  return ordered;
}

function ticketColumns(state: ScanTicketState): {
  state: ScanTicketState["state"];
  outcome: string | null;
  runId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
} {
  switch (state.state) {
    case "pending":
    case "deferred":
      return { state: state.state, outcome: null, runId: null, startedAt: null, finishedAt: null };
    case "running":
      return { state: state.state, outcome: null, runId: null, startedAt: state.startedAt, finishedAt: null };
    case "done":
      return {
        state: state.state,
        outcome: state.outcome,
        runId: state.runId,
        startedAt: state.startedAt,
        finishedAt: state.finishedAt,
      };
  }
}

function parseScanRecord(raw: string): ScanRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = scanRecordSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    // Corrupted JSON in `record_json` is skipped rather than failing read queries.
    return null;
  }
}

function writeScanRecordToDb(
  db: Database,
  scanId: string,
  projectRoot: string,
  projectName: string,
  record: ScanRecord,
): void {
  const upsertScan = db.query(`
    INSERT INTO scans (
      scan_id, project_root, project_name, pipeline, provider, queue,
      limit_count, started_at, finished_at, abort_phase, abort_reason, record_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scan_id) DO UPDATE SET
      project_root = excluded.project_root,
      project_name = excluded.project_name,
      pipeline = excluded.pipeline,
      provider = excluded.provider,
      queue = excluded.queue,
      limit_count = excluded.limit_count,
      started_at = excluded.started_at,
      finished_at = excluded.finished_at,
      abort_phase = excluded.abort_phase,
      abort_reason = excluded.abort_reason,
      record_json = excluded.record_json
  `);

  const deleteTickets = db.query("DELETE FROM scan_tickets WHERE scan_id = ?");
  const insertTicket = db.query(`
    INSERT INTO scan_tickets (
      scan_id, position, ticket, state, outcome, run_id, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const orderedTickets = orderedTicketKeys(record);

  db.transaction(() => {
    upsertScan.run(
      scanId,
      projectRoot,
      projectName,
      record.pipeline,
      record.provider || null,
      record.queue || null,
      record.limit,
      record.startedAt,
      record.finishedAt,
      record.abort?.phase ?? null,
      record.abort?.reason ?? null,
      JSON.stringify(record),
    );

    deleteTickets.run(scanId);

    for (let position = 0; position < orderedTickets.length; position += 1) {
      const ticket = orderedTickets[position]!;
      const ticketState = record.tickets[ticket]!;
      const cols = ticketColumns(ticketState);
      insertTicket.run(scanId, position, ticket, cols.state, cols.outcome, cols.runId, cols.startedAt, cols.finishedAt);
    }
  }).immediate();
}

/** Upsert a scan under its own identity and project, as an import carries it. */
export function writeStoredScan(db: Database, scan: StoredScan): void {
  writeScanRecordToDb(db, scan.scanId, scan.projectRoot, scan.projectName, scan.record);
}

export class SqliteScanStore implements ScanStore {
  private readonly projectRoot: string;

  private readonly projectName: string;

  private readonly db: Database | undefined;

  private readonly dbPath: string | undefined;

  private readonly env: NodeJS.ProcessEnv | undefined;

  private readonly shortId = randomUUID().slice(0, 8);

  private resolvedScanId: string | undefined;

  constructor(options: SqliteScanStoreOptions = {}) {
    this.projectRoot = resolveProjectRoot(options.projRoot ?? process.cwd());
    this.projectName = basename(this.projectRoot) || this.projectRoot;
    this.db = options.db;
    this.dbPath = options.dbPath;
    this.env = options.env;
    this.resolvedScanId = options.scanId;
  }

  /** Stable scan identifier used by this store once initialized or explicitly provided. */
  get scanId(): string | undefined {
    return this.resolvedScanId;
  }

  write(record: ScanRecord): void {
    const scanId = this.resolvedScanId ?? makeScanId(record, this.shortId);
    this.resolvedScanId = scanId;

    if (this.db) {
      writeScanRecordToDb(this.db, scanId, this.projectRoot, this.projectName, record);
      return;
    }

    withRunsDb({ path: this.dbPath, env: this.env }, (db) => {
      writeScanRecordToDb(db, scanId, this.projectRoot, this.projectName, record);
    });
  }
}

/** Read and validate one persisted scan record by `scanId`, or `null` if absent or invalid. */
export function readScanRecord(db: Database, scanId: string): ScanRecord | null {
  const row = db
    .query<{ record_json: string }, [string]>("SELECT record_json FROM scans WHERE scan_id = ?")
    .get(scanId);
  if (!row) return null;
  return parseScanRecord(row.record_json);
}

/** A scan as `db rebind` and the purge judge it, read from its columns so a
 *  record the schema no longer accepts is still moved or purged. */
export interface ScanPlacementRow {
  readonly scanId: string;
  readonly projectRoot: string;
  readonly finishedAt: string | null;
}

export function listScanPlacements(db: Database): ScanPlacementRow[] {
  return db
    .query<{ scan_id: string; project_root: string; finished_at: string | null }, []>(
      "SELECT scan_id, project_root, finished_at FROM scans",
    )
    .all()
    .map((raw) => ({ scanId: raw.scan_id, projectRoot: raw.project_root, finishedAt: raw.finished_at }));
}

export function relocateScan(db: Database, scanId: string, projectRoot: string, projectName: string): boolean {
  return (
    db
      .query("UPDATE scans SET project_root = ?, project_name = ? WHERE scan_id = ?")
      .run(projectRoot, projectName, scanId).changes > 0
  );
}

/** Remove the scan with its tickets. */
export function deleteScan(db: Database, scanId: string): boolean {
  return db.query("DELETE FROM scans WHERE scan_id = ?").run(scanId).changes > 0;
}

interface ScanRow {
  scan_id: string;
  project_root: string;
  project_name: string;
  record_json: string;
}

/** List persisted scans ordered newest first, optionally filtered by canonical `projectRoot`. */
export function listScans(db: Database, projectRoot?: string): StoredScan[] {
  const rows =
    projectRoot !== undefined
      ? db
          .query<ScanRow, [string]>(
            `SELECT scan_id, project_root, project_name, record_json
             FROM scans
             WHERE project_root = ?
             ORDER BY started_at DESC, scan_id DESC`,
          )
          .all(projectRoot)
      : db
          .query<ScanRow, []>(
            `SELECT scan_id, project_root, project_name, record_json
             FROM scans
             ORDER BY started_at DESC, scan_id DESC`,
          )
          .all();

  const scans: StoredScan[] = [];
  for (const row of rows) {
    const record = parseScanRecord(row.record_json);
    if (!record) continue;
    scans.push({
      scanId: row.scan_id,
      projectRoot: row.project_root,
      projectName: row.project_name,
      record,
    });
  }
  return scans;
}
