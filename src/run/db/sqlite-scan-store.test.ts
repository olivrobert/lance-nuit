import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ScanRecord } from "../scan-record.js";
import { LANCENUIT_DB_ENV, openRunsDb, withRunsDb } from "./connection.js";
import { listScans, readScanRecord, SqliteScanStore } from "./sqlite-scan-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBaseScan(overrides: Partial<ScanRecord> = {}): ScanRecord {
  return {
    version: 1,
    pipeline: "fix-bugs",
    provider: "jira",
    project: "DEMO",
    queue: "ready",
    startedAt: "2026-11-28T10:00:00.000Z",
    finishedAt: null,
    limit: 2,
    discovered: null,
    tickets: {},
    abort: null,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SqliteScanStore", () => {
  test("persists full scan lifecycle as one scans row and ordered scan_tickets", () => {
    const projDir = makeTempDir("ln-scan-proj-");
    const db = openRunsDb({ path: ":memory:" });

    try {
      const store = new SqliteScanStore({ db, projRoot: projDir });

      // 1. Begin (before discovery)
      const initial = makeBaseScan();
      store.write(initial);
      const scanId = store.scanId!;
      expect(scanId).toContain("20261128T100000000Z-fix-bugs-");
      expect(readScanRecord(db, scanId)).toEqual(initial);

      // 2. Discovered with limit = 2 (3rd ticket deferred)
      const discovered: ScanRecord = {
        ...initial,
        discovered: ["DEMO-3", "DEMO-1", "DEMO-2"],
        tickets: {
          "DEMO-3": { state: "pending" },
          "DEMO-1": { state: "pending" },
          "DEMO-2": { state: "deferred" },
        },
      };
      store.write(discovered);

      // 3. Running first ticket
      const running: ScanRecord = {
        ...discovered,
        tickets: {
          ...discovered.tickets,
          "DEMO-3": { state: "running", startedAt: "2026-11-28T10:00:05.000Z" },
        },
      };
      store.write(running);

      // 4. First ticket done, second aborted between tickets
      const finished: ScanRecord = {
        ...running,
        finishedAt: "2026-11-28T10:05:00.000Z",
        tickets: {
          "DEMO-3": {
            state: "done",
            startedAt: "2026-11-28T10:00:05.000Z",
            finishedAt: "2026-11-28T10:04:00.000Z",
            outcome: "fixed",
            runId: "run-demo-3",
          },
          "DEMO-1": { state: "pending" },
          "DEMO-2": { state: "deferred" },
        },
        abort: {
          phase: "between-tickets",
          reason: "Working tree dirty after DEMO-3",
        },
      };
      store.write(finished);

      // Still a single scans row for all transitions.
      const scanCount = db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM scans").get();
      expect(scanCount?.c).toBe(1);

      const scanRow = db
        .query<
          {
            project_root: string;
            project_name: string;
            limit_count: number | null;
            finished_at: string | null;
            abort_phase: string | null;
            abort_reason: string | null;
          },
          [string]
        >(
          `SELECT project_root, project_name, limit_count, finished_at, abort_phase, abort_reason
           FROM scans WHERE scan_id = ?`,
        )
        .get(scanId);

      const canonicalProj = realpathSync(projDir);
      expect(scanRow).toEqual({
        project_root: canonicalProj,
        project_name: basename(canonicalProj),
        limit_count: 2,
        finished_at: "2026-11-28T10:05:00.000Z",
        abort_phase: "between-tickets",
        abort_reason: "Working tree dirty after DEMO-3",
      });

      // scan_tickets match discovered order and columns.
      const tickets = db
        .query<
          {
            position: number;
            ticket: string;
            state: string;
            outcome: string | null;
            run_id: string | null;
            started_at: string | null;
            finished_at: string | null;
          },
          [string]
        >(
          `SELECT position, ticket, state, outcome, run_id, started_at, finished_at
           FROM scan_tickets WHERE scan_id = ? ORDER BY position ASC`,
        )
        .all(scanId);

      expect(tickets).toEqual([
        {
          position: 0,
          ticket: "DEMO-3",
          state: "done",
          outcome: "fixed",
          run_id: "run-demo-3",
          started_at: "2026-11-28T10:00:05.000Z",
          finished_at: "2026-11-28T10:04:00.000Z",
        },
        {
          position: 1,
          ticket: "DEMO-1",
          state: "pending",
          outcome: null,
          run_id: null,
          started_at: null,
          finished_at: null,
        },
        {
          position: 2,
          ticket: "DEMO-2",
          state: "deferred",
          outcome: null,
          run_id: null,
          started_at: null,
          finished_at: null,
        },
      ]);

      expect(readScanRecord(db, scanId)).toEqual(finished);
    } finally {
      db.close();
    }
  });

  test("listScans filters by projectRoot, sorts newest first, and ignores corrupted JSON", () => {
    const projA = makeTempDir("ln-scan-a-");
    const projB = makeTempDir("ln-scan-b-");
    const db = openRunsDb({ path: ":memory:" });

    try {
      const storeA1 = new SqliteScanStore({ db, projRoot: projA, scanId: "scan-a-old" });
      const storeA2 = new SqliteScanStore({ db, projRoot: projA, scanId: "scan-a-new" });
      const storeB = new SqliteScanStore({ db, projRoot: projB, scanId: "scan-b-mid" });

      storeA1.write(makeBaseScan({ startedAt: "2026-11-28T08:00:00.000Z", finishedAt: "2026-11-28T08:05:00.000Z" }));
      storeB.write(makeBaseScan({ startedAt: "2026-11-28T09:00:00.000Z", finishedAt: "2026-11-28T09:05:00.000Z" }));
      storeA2.write(makeBaseScan({ startedAt: "2026-11-28T11:00:00.000Z", finishedAt: "2026-11-28T11:05:00.000Z" }));

      // Insert a corrupted row to ensure readers degrade cleanly.
      db.query(
        `INSERT INTO scans (scan_id, project_root, project_name, pipeline, started_at, record_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("scan-corrupt", realpathSync(projA), "a", "dev", "2026-11-28T12:00:00.000Z", "{bad-json");

      expect(readScanRecord(db, "scan-corrupt")).toBeNull();
      expect(readScanRecord(db, "scan-missing")).toBeNull();

      const all = listScans(db);
      expect(all.map((s) => s.scanId)).toEqual(["scan-a-new", "scan-b-mid", "scan-a-old"]);

      const onlyA = listScans(db, realpathSync(projA));
      expect(onlyA.map((s) => s.scanId)).toEqual(["scan-a-new", "scan-a-old"]);
    } finally {
      db.close();
    }
  });

  test("works with file-backed databases via dbPath and env without leaking connections", () => {
    const dir = makeTempDir("ln-scan-file-");
    const dbPath = join(dir, "scans.sqlite");
    const projDir = makeTempDir("ln-scan-proj-file-");

    const storeByPath = new SqliteScanStore({ dbPath, projRoot: projDir, scanId: "by-path" });
    storeByPath.write(makeBaseScan({ startedAt: "2026-11-28T10:00:00.000Z" }));

    const storeByEnv = new SqliteScanStore({
      env: { [LANCENUIT_DB_ENV]: dbPath },
      projRoot: projDir,
      scanId: "by-env",
    });
    storeByEnv.write(makeBaseScan({ startedAt: "2026-11-28T10:30:00.000Z" }));

    const listed = withRunsDb({ path: dbPath, readonly: true }, (db) => listScans(db));
    expect(listed.map((s) => s.scanId)).toEqual(["by-env", "by-path"]);
  });
});
