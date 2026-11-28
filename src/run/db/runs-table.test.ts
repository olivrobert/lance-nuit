import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openRunsDb } from "./connection.js";
import {
  ancestorRunLocks,
  appendRunEventRows,
  claimRunLock,
  clearRunClosure,
  deleteRun,
  importRunEventRows,
  insertNewRun,
  listRunRows,
  markLatest,
  type RunRowWrite,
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

let db: Database;

beforeEach(() => {
  db = openRunsDb({ path: ":memory:" });
});

afterEach(() => {
  db.close();
});

function row(runId: string, state: Record<string, unknown> = {}, extra: Partial<RunRowWrite> = {}): RunRowWrite {
  return {
    runId,
    projectRoot: "/repo",
    projectName: "repo",
    stateJson: JSON.stringify({
      runId,
      pipeline: "dev",
      ticket: "T-1",
      status: "RUNNING",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
      steps: [],
      ...state,
    }),
    ...extra,
  };
}

const ME = { pid: process.pid, pidStart: null, nonce: "me" };
const alive = () => true;
const dead = () => false;

describe("upsertRun", () => {
  test("replace writes the snapshot and keeps the stored log dir and metadata", () => {
    expect(upsertRun(db, row("r1", {}, { logDir: "/logs/r1", origin: "chief" }), "replace")).toBe(true);
    expect(upsertRun(db, row("r1", { status: "PASS" }), "replace")).toBe(true);
    const stored = readRunRow(db, "r1");
    expect(stored).toMatchObject({ status: "PASS", logDir: "/logs/r1", origin: "chief", pipeline: "dev" });
  });

  test("monotone never regresses a newer stored row", () => {
    upsertRun(db, row("r1", { updatedAt: "2026-11-28T02:00:00.000Z", status: "PASS" }), "replace");
    expect(upsertRun(db, row("r1", { updatedAt: "2026-11-28T01:00:00.000Z" }, { origin: "vm" }), "monotone")).toBe(
      false,
    );
    expect(readRunRow(db, "r1")).toMatchObject({ status: "PASS", origin: null });
    expect(upsertRun(db, row("r1", { updatedAt: "2026-11-28T03:00:00.000Z", status: "FAIL" }), "monotone")).toBe(true);
    expect(readRunRow(db, "r1")?.status).toBe("FAIL");
  });

  test("writes metrics and history_only", () => {
    upsertRun(
      db,
      row(
        "r1",
        {},
        {
          historyOnly: true,
          metrics: {
            costUsd: 1.5,
            costEstimated: true,
            costUnknown: false,
            durationMs: 1000,
            tokensInput: 1,
            tokensOutput: 2,
            tokensCacheRead: 3,
            tokensCacheWrite: 4,
          },
        },
      ),
      "replace",
    );
    expect(readRunRow(db, "r1")).toMatchObject({
      historyOnly: true,
      metrics: { costUsd: 1.5, costEstimated: true, durationMs: 1000, tokensCacheWrite: 4 },
    });
    upsertRun(db, row("r1", { status: "PASS" }), "replace");
    expect(readRunRow(db, "r1")).toMatchObject({ status: "PASS", historyOnly: false, metrics: { costUsd: 1.5 } });
  });
});

describe("latest", () => {
  test("insertNewRun selects the run, takes its lock, and unselects the previous one", () => {
    insertNewRun(db, row("r1"), { latest: true, lock: ME });
    insertNewRun(db, row("r2"), { latest: true, lock: ME });
    expect(readLatestRunRow(db, "/repo", "dev", "T-1")?.runId).toBe("r2");
    expect(readRunRow(db, "r1")?.isLatest).toBe(false);
    expect(readRunLock(db, "r2")).toMatchObject({ pid: process.pid, nonce: "me" });
  });

  test("one latest per project, ticket and pipeline", () => {
    insertNewRun(db, row("a"), { latest: true });
    insertNewRun(db, row("b", { ticket: undefined }), { latest: true });
    insertNewRun(db, row("c", { pipeline: "other" }), { latest: true });
    insertNewRun(db, row("d", {}, { projectRoot: "/other" }), { latest: true });
    expect(listRunRows(db).filter((r) => r.isLatest)).toHaveLength(4);
    expect(readLatestRunRow(db, "/repo", "dev", null)?.runId).toBe("b");
    markLatest(db, "a");
    expect(readLatestRunRow(db, "/repo", "dev", "T-1")?.runId).toBe("a");
  });

  test("a row moved to another project leaves its latest selection behind", () => {
    insertNewRun(db, row("a"), { latest: true });
    insertNewRun(db, row("b", {}, { projectRoot: "/other" }), { latest: true });
    upsertRun(db, row("a", {}, { projectRoot: "/other" }), "replace");
    expect(readRunRow(db, "a")?.isLatest).toBe(false);
    expect(readLatestRunRow(db, "/other", "dev", "T-1")?.runId).toBe("b");
  });

  test("a history_only row is never the latest a resume selects", () => {
    insertNewRun(db, row("h", {}, { historyOnly: true }), { latest: true });
    expect(readLatestRunRow(db, "/repo", "dev", "T-1")).toBeNull();
  });
});

describe("listRunRows", () => {
  test("filters by project, ticket, pipeline and roots", () => {
    upsertRun(db, row("root", { updatedAt: "2026-11-28T01:00:00.000Z" }), "replace");
    upsertRun(db, row("child", { parentRunId: "root", updatedAt: "2026-11-28T02:00:00.000Z" }), "replace");
    upsertRun(db, row("loose", { ticket: undefined }), "replace");
    upsertRun(db, row("elsewhere", {}, { projectRoot: "/x" }), "replace");
    upsertRun(db, row("old", {}, { historyOnly: true }), "replace");
    const ids = (filter: Parameters<typeof listRunRows>[1]) => listRunRows(db, filter).map((r) => r.runId);
    expect(ids({ projectRoot: "/repo", ticket: "T-1" })).toEqual(["child", "root"]);
    expect(ids({ projectRoot: "/repo", ticket: "T-1", rootsOnly: true })).toEqual(["root"]);
    expect(ids({ projectRoot: "/repo", ticket: null })).toEqual(["loose"]);
    expect(ids({ projectRoot: "/repo", ticket: "T-1", includeHistoryOnly: true })).toContain("old");
    expect(ids({ pipeline: "nope" })).toEqual([]);
  });

  test("finds a run by its log directory", () => {
    upsertRun(db, row("r1", {}, { logDir: "/logs/r1" }), "replace");
    expect(readRunRowByLogDir(db, "/logs/r1")?.runId).toBe("r1");
    expect(readRunRowByLogDir(db, "/logs/none")).toBeNull();
  });
});

describe("run locks", () => {
  test("claim is re-entrant on pid and nonce, refused while a live holder has it, reclaimed once dead", () => {
    upsertRun(db, row("r1"), "replace");
    expect(claimRunLock(db, "r1", ME, alive).kind).toBe("acquired");
    expect(claimRunLock(db, "r1", ME, alive).kind).toBe("reentrant");
    const other = { pid: 999_999_999, pidStart: null, nonce: "other" };
    const held = claimRunLock(db, "r1", other, alive);
    expect(held).toMatchObject({ kind: "held", holder: { pid: process.pid } });
    expect(claimRunLock(db, "r1", other, dead).kind).toBe("acquired");
    expect(readRunLock(db, "r1")?.nonce).toBe("other");
  });

  test("our pid under another nonce is a recycled pid: reclaimed without probing", () => {
    upsertRun(db, row("r1"), "replace");
    claimRunLock(db, "r1", { ...ME, nonce: "previous-incarnation" }, alive);
    expect(claimRunLock(db, "r1", ME, alive).kind).toBe("acquired");
  });

  test("a run that does not exist cannot be claimed", () => {
    expect(claimRunLock(db, "ghost", ME, alive).kind).toBe("missing");
  });

  test("release only removes our own lock", () => {
    upsertRun(db, row("r1"), "replace");
    claimRunLock(db, "r1", ME, alive);
    expect(releaseRunLock(db, "r1", { pid: process.pid, nonce: "not-me" })).toBe(false);
    expect(releaseRunLock(db, "r1", ME)).toBe(true);
    expect(readRunLock(db, "r1")).toBeNull();
  });

  test("ancestor locks climb parent_run_id, nearest first, and survive a loop", () => {
    upsertRun(db, row("root"), "replace");
    upsertRun(db, row("mid", { parentRunId: "root" }), "replace");
    upsertRun(db, row("leaf", { parentRunId: "mid" }), "replace");
    claimRunLock(db, "root", ME, alive);
    expect(ancestorRunLocks(db, "leaf").map((lock) => lock.runId)).toEqual(["root"]);
    claimRunLock(db, "mid", ME, alive);
    expect(ancestorRunLocks(db, "leaf").map((lock) => lock.runId)).toEqual(["mid", "root"]);
    upsertRun(db, row("a", { parentRunId: "b" }), "replace");
    upsertRun(db, row("b", { parentRunId: "a" }), "replace");
    expect(ancestorRunLocks(db, "a")).toEqual([]);
  });
});

describe("metadata", () => {
  test("closure is set and cleared", () => {
    upsertRun(db, row("r1"), "replace");
    setRunClosure(db, "r1", { closedAt: "t", closedBy: "me", runUpdatedAt: "u" });
    expect(readRunRow(db, "r1")?.closure).toEqual({ closedAt: "t", closedBy: "me", runUpdatedAt: "u" });
    expect(clearRunClosure(db, "r1")).toBe(true);
    expect(clearRunClosure(db, "r1")).toBe(false);
    expect(readRunRow(db, "r1")?.closure).toBeNull();
  });

  test("origin and git info", () => {
    upsertRun(db, row("r1"), "replace");
    expect(setRunOrigin(db, "r1", "chief")).toBe(true);
    expect(setRunOrigin(db, "ghost", "chief")).toBe(false);
    setRunGitInfo(db, "r1", { branch: "main" });
    setRunGitInfo(db, "r1", { commitSha: "abc" });
    expect(readRunRow(db, "r1")).toMatchObject({ origin: "chief", branch: "main", commitSha: "abc" });
  });
});

describe("run events", () => {
  test("append numbers events after the last seq; import is idempotent", () => {
    upsertRun(db, row("r1"), "replace");
    appendRunEventRows(db, "r1", [
      { ts: "1", type: "run.started", payloadJson: "{}" },
      { ts: "2", type: "run.resumed", payloadJson: "{}" },
    ]);
    appendRunEventRows(db, "r1", [{ ts: "3", type: "run.finished", payloadJson: "{}" }]);
    expect(readRunEventRows(db, "r1").map((event) => [event.seq, event.type])).toEqual([
      [1, "run.started"],
      [2, "run.resumed"],
      [3, "run.finished"],
    ]);
    expect(importRunEventRows(db, "r1", [{ seq: 3, ts: "3", type: "x", payloadJson: "{}" }])).toBe(0);
    expect(importRunEventRows(db, "r1", [{ seq: 4, ts: "4", type: "y", payloadJson: "{}" }])).toBe(1);
  });

  test("deleting a run removes its journal and lock", () => {
    upsertRun(db, row("r1"), "replace");
    claimRunLock(db, "r1", ME, alive);
    appendRunEventRows(db, "r1", [{ ts: "1", type: "t", payloadJson: "{}" }]);
    expect(deleteRun(db, "r1")).toBe(true);
    expect(readRunEventRows(db, "r1")).toEqual([]);
    expect(readRunLock(db, "r1")).toBeNull();
    expect(deleteRun(db, "r1")).toBe(false);
  });

  test("events of an unknown run are refused", () => {
    expect(() => appendRunEventRows(db, "ghost", [{ ts: "1", type: "t", payloadJson: "{}" }])).toThrow();
  });
});
