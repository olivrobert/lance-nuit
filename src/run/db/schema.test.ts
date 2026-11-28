import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  assertCompatibleSchemaVersion,
  FutureSchemaVersionError,
  migrateRunsDb,
  SUPPORTED_SCHEMA_VERSION,
} from "./schema.js";

function openMemoryDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

describe("schema migrations and invariants", () => {
  test("migrateRunsDb creates v1 schema and sets PRAGMA user_version idempotently", () => {
    const db = openMemoryDb();
    try {
      migrateRunsDb(db);

      expect(assertCompatibleSchemaVersion(db)).toBe(SUPPORTED_SCHEMA_VERSION);

      const tables = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => row.name);
      expect(tables).toEqual(["run_events", "run_locks", "runs", "scan_tickets", "scans"]);

      const indexes = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => row.name);
      expect(indexes).toEqual([
        "idx_runs_latest",
        "idx_runs_origin",
        "idx_runs_parent",
        "idx_runs_project_ticket",
        "idx_runs_status_updated",
        "idx_scans_project",
      ]);

      // Seed a row and re-run migration to prove idempotency.
      db.query("INSERT INTO runs (run_id, project_root, project_name, state_json) VALUES (?, ?, ?, ?)").run(
        "run-1",
        "/repo/a",
        "a",
        JSON.stringify({ pipeline: "build", status: "DONE" }),
      );

      migrateRunsDb(db);
      expect(assertCompatibleSchemaVersion(db)).toBe(1);
      const count = db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM runs").get();
      expect(count?.c).toBe(1);
    } finally {
      db.close();
    }
  });

  test("fails closed with FutureSchemaVersionError when user_version exceeds supported version", () => {
    const db = openMemoryDb();
    try {
      db.exec("PRAGMA user_version = 99");

      expect(() => assertCompatibleSchemaVersion(db)).toThrow(FutureSchemaVersionError);
      expect(() => migrateRunsDb(db)).toThrow(FutureSchemaVersionError);

      try {
        migrateRunsDb(db);
      } catch (error) {
        expect(error).toBeInstanceOf(FutureSchemaVersionError);
        const versionError = error as FutureSchemaVersionError;
        expect(versionError.foundVersion).toBe(99);
        expect(versionError.supportedVersion).toBe(SUPPORTED_SCHEMA_VERSION);
        expect(versionError.message).toContain("99");
        expect(versionError.message).toContain(String(SUPPORTED_SCHEMA_VERSION));
      }
    } finally {
      db.close();
    }
  });

  test("GENERATED STORED columns populate accurately from state_json", () => {
    const db = openMemoryDb();
    try {
      migrateRunsDb(db);

      const fullState = {
        ticket: "PROJ-42",
        pipeline: "implement",
        parentRunId: "run-parent",
        rootRunId: "run-root",
        forkedFrom: "run-prev",
        supersededBy: "run-next",
        status: "FAIL",
        createdAt: "2026-11-28T10:00:00.000Z",
        updatedAt: "2026-11-28T10:05:00.000Z",
        worktree: true,
        outcome: {
          phase: "step",
          failKind: "agent",
          failCause: "timeout",
          stopKind: "budget",
        },
      };

      db.query("INSERT INTO runs (run_id, project_root, project_name, state_json) VALUES (?, ?, ?, ?)").run(
        "run-full",
        "/repo/demo",
        "demo",
        JSON.stringify(fullState),
      );

      const row = db
        .query<
          {
            ticket: string | null;
            pipeline: string;
            parent_run_id: string | null;
            root_run_id: string | null;
            forked_from: string | null;
            superseded_by: string | null;
            status: string;
            created_at: string;
            updated_at: string;
            worktree: number;
            fail_phase: string | null;
            fail_kind: string | null;
            fail_cause: string | null;
            stop_kind: string | null;
          },
          [string]
        >(
          `SELECT ticket, pipeline, parent_run_id, root_run_id, forked_from, superseded_by,
                  status, created_at, updated_at, worktree, fail_phase, fail_kind, fail_cause, stop_kind
           FROM runs WHERE run_id = ?`,
        )
        .get("run-full");

      expect(row).toEqual({
        ticket: "PROJ-42",
        pipeline: "implement",
        parent_run_id: "run-parent",
        root_run_id: "run-root",
        forked_from: "run-prev",
        superseded_by: "run-next",
        status: "FAIL",
        created_at: "2026-11-28T10:00:00.000Z",
        updated_at: "2026-11-28T10:05:00.000Z",
        worktree: 1,
        fail_phase: "step",
        fail_kind: "agent",
        fail_cause: "timeout",
        stop_kind: "budget",
      });

      // Fallback values when optional fields are absent.
      db.query("INSERT INTO runs (run_id, project_root, project_name, state_json) VALUES (?, ?, ?, ?)").run(
        "run-minimal",
        "/repo/demo",
        "demo",
        JSON.stringify({ createdAt: "2026-11-28T09:00:00.000Z" }),
      );

      const minimal = db
        .query<
          { ticket: string | null; pipeline: string; status: string; updated_at: string; worktree: number },
          [string]
        >("SELECT ticket, pipeline, status, updated_at, worktree FROM runs WHERE run_id = ?")
        .get("run-minimal");

      expect(minimal).toEqual({
        ticket: null,
        pipeline: "",
        status: "UNKNOWN",
        updated_at: "2026-11-28T09:00:00.000Z",
        worktree: 0,
      });
    } finally {
      db.close();
    }
  });

  test("idx_runs_latest enforces uniqueness per (project_root, ticket, pipeline) including NULL ticket", () => {
    const db = openMemoryDb();
    try {
      migrateRunsDb(db);

      const insert = db.query(
        "INSERT INTO runs (run_id, project_root, project_name, state_json, is_latest) VALUES (?, ?, ?, ?, ?)",
      );

      // Multiple historical (is_latest = 0) runs for the same tuple are allowed.
      insert.run("r1", "/repo/a", "a", JSON.stringify({ ticket: "T-1", pipeline: "dev" }), 0);
      insert.run("r2", "/repo/a", "a", JSON.stringify({ ticket: "T-1", pipeline: "dev" }), 0);
      insert.run("r3", "/repo/a", "a", JSON.stringify({ ticket: "T-1", pipeline: "dev" }), 1);

      // A second is_latest = 1 for the same (project_root, ticket, pipeline) must fail.
      expect(() => insert.run("r4", "/repo/a", "a", JSON.stringify({ ticket: "T-1", pipeline: "dev" }), 1)).toThrow();

      // Different pipeline or project can have its own is_latest = 1.
      insert.run("r5", "/repo/a", "a", JSON.stringify({ ticket: "T-1", pipeline: "review" }), 1);
      insert.run("r6", "/repo/b", "b", JSON.stringify({ ticket: "T-1", pipeline: "dev" }), 1);

      // NULL ticket uniqueness is enforced via COALESCE(ticket, '').
      insert.run("r7", "/repo/a", "a", JSON.stringify({ pipeline: "nightly" }), 1);
      expect(() => insert.run("r8", "/repo/a", "a", JSON.stringify({ pipeline: "nightly" }), 1)).toThrow();
    } finally {
      db.close();
    }
  });

  test("ON DELETE CASCADE removes child rows in run_events, run_locks, and scan_tickets", () => {
    const db = openMemoryDb();
    try {
      migrateRunsDb(db);

      db.query("INSERT INTO runs (run_id, project_root, project_name, state_json) VALUES (?, ?, ?, ?)").run(
        "run-cascade",
        "/repo/a",
        "a",
        JSON.stringify({ pipeline: "dev" }),
      );
      db.query("INSERT INTO run_events (run_id, seq, ts, type, payload_json) VALUES (?, ?, ?, ?, ?)").run(
        "run-cascade",
        1,
        "2026-11-28T10:00:00.000Z",
        "run.started",
        "{}",
      );
      db.query("INSERT INTO run_locks (run_id, pid, pid_start, nonce, acquired_at) VALUES (?, ?, ?, ?, ?)").run(
        "run-cascade",
        1234,
        "start-1",
        "nonce-1",
        "2026-11-28T10:00:00.000Z",
      );

      db.query("DELETE FROM runs WHERE run_id = ?").run("run-cascade");

      expect(db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM run_events").get()?.c).toBe(0);
      expect(db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM run_locks").get()?.c).toBe(0);

      db.query(
        `INSERT INTO scans (scan_id, project_root, project_name, pipeline, started_at, record_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("scan-1", "/repo/a", "a", "dev", "2026-11-28T10:00:00.000Z", "{}");
      db.query(
        `INSERT INTO scan_tickets (scan_id, position, ticket, state)
         VALUES (?, ?, ?, ?)`,
      ).run("scan-1", 0, "PROJ-1", "pending");

      db.query("DELETE FROM scans WHERE scan_id = ?").run("scan-1");

      expect(db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM scan_tickets").get()?.c).toBe(0);
    } finally {
      db.close();
    }
  });
});
