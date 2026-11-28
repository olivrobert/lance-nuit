import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunsDb, withRunsDb } from "../../run/db/connection.js";
import { appendRunEventRows, markLatest, readRunRow, upsertRun } from "../../run/db/runs-table.js";
import { parseRunnerArgs } from "../cli/parse.js";
import { CliError } from "../cli-options.js";
import { backupRunsDatabase, cleanRunsDatabase, rebindRunsDatabase } from "./runs-db.js";

const OLD = "2026-01-01T00:00:00.000Z";
const NOW = Date.parse("2026-11-28T00:00:00.000Z");

let dirs: string[] = [];
let dbPath: string;

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ln-runs-db-")));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  dbPath = join(tempDir(), "runs.sqlite");
  process.env.LANCENUIT_DB = dbPath;
});

afterEach(() => {
  delete process.env.LANCENUIT_DB;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** A run of `root` whose log directory exists on disk. */
function seed(runId: string, root: string, status = "PASS", ticket = "T-1"): string {
  const logDir = join(root, ".lance-nuit", "work-items", ticket, "runs", "dev", runId);
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "feed.jsonl"), "{}\n");
  withRunsDb({ path: dbPath }, (db) => {
    upsertRun(
      db,
      {
        runId,
        projectRoot: root,
        projectName: "p",
        logDir,
        stateJson: JSON.stringify({
          runId,
          pipeline: "dev",
          ticket,
          status,
          createdAt: OLD,
          updatedAt: OLD,
          cwd: root,
          steps: [],
        }),
      },
      "replace",
    );
    markLatest(db, runId);
    appendRunEventRows(db, runId, [{ ts: OLD, type: "run.started", payloadJson: "{}" }]);
  });
  return logDir;
}

function rowOf(runId: string) {
  return withRunsDb({ path: dbPath, readonly: true }, (db) => readRunRow(db, runId));
}

describe("CLI", () => {
  test("db backup and db rebind take their operands, clean --db its own options", () => {
    expect(parseRunnerArgs(["/tmp/copy.sqlite", "--db-backup"]).dbBackup).toBe(true);
    expect(parseRunnerArgs(["/old", "--db-rebind", "--to", "/new"]).rebindTo).toBe("/new");
    const purge = parseRunnerArgs([
      "--clean",
      "--db",
      "--older-than",
      "90d",
      "--project",
      "/a",
      "--dry-run",
      "--missing-projects",
    ]);
    expect(purge).toMatchObject({ db: true, dryRun: true, missingProjects: true, projects: ["/a"] });
  });

  test.each([
    [["--db-rebind", "--to", "/new"]],
    [["/old", "--db-rebind"]],
    [["/old", "--to", "/new"]],
    [["--clean", "--db"]],
    [["--clean", "--db", "--logs-only", "--older-than", "1d"]],
    [["T-1", "--clean", "--db", "--older-than", "1d"]],
    [["--clean", "--logs-only", "--missing-projects"]],
    [["--clean", "--logs-only", "--dry-run"]],
    [["--clean", "--logs-only", "--with-logs"]],
    [["--db", "--older-than", "1d"]],
    [["/a", "--db-backup", "--export-runs"]],
  ])("%p is refused", (argv) => {
    expect(() => parseRunnerArgs(argv)).toThrow(CliError);
  });
});

describe("backupRunsDatabase", () => {
  test("copies the database after its last writer closed, and never overwrites a file", () => {
    seed("r1", tempDir());
    const target = join(tempDir(), "nested", "copy.sqlite");
    expect(backupRunsDatabase(target)).toBe(target);
    const copy = openRunsDb({ path: target, readonly: true });
    try {
      expect(copy.query("SELECT run_id FROM runs").all()).toEqual([{ run_id: "r1" }]);
      expect(copy.query("SELECT COUNT(*) AS n FROM run_events").get()).toEqual({ n: 1 });
    } finally {
      copy.close();
    }
    const taken = join(tempDir(), "taken");
    writeFileSync(taken, "keep me");
    expect(() => backupRunsDatabase(taken)).toThrow("already exists");
    expect(readFileSync(taken, "utf8")).toBe("keep me");
  });

  test("refuses when this machine has no runs database", () => {
    expect(() => backupRunsDatabase(join(tempDir(), "copy.sqlite"))).toThrow("no runs database");
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe("rebindRunsDatabase", () => {
  test("moves a project to its new root, then finds nothing left to move", () => {
    const from = join(tempDir(), "old-app");
    seed("r1", from);
    const to = tempDir();
    expect(rebindRunsDatabase(from, to).outcome).toEqual({ kind: "rebound", runs: 1, scans: 0 });
    expect(rowOf("r1")).toMatchObject({ projectRoot: to, isLatest: true });
    expect(rebindRunsDatabase(from, to).outcome).toEqual({ kind: "rebound", runs: 0, scans: 0 });
  });

  test("refuses a new root that does not exist or sits inside the old one", () => {
    const from = tempDir();
    expect(() => rebindRunsDatabase(from, join(from, "missing"))).toThrow("does not exist");
    mkdirSync(join(from, "inner"));
    expect(() => rebindRunsDatabase(from, join(from, "inner"))).toThrow("inside");
  });
});

describe("cleanRunsDatabase", () => {
  const options = {
    olderThan: "30d",
    keepFailed: false,
    missingProjects: false,
    withLogs: true,
    dryRun: false,
    now: NOW,
  };

  test("a dry run reports the purge and leaves the database file untouched", () => {
    const logDir = seed("r1", tempDir());
    const files = [dbPath, `${dbPath}-wal`].filter((path) => existsSync(path));
    const snapshot = () =>
      files.map((path) => ({ bytes: readFileSync(path).toString("hex"), mtime: statSync(path).mtimeMs }));
    const before = snapshot();
    const preview = cleanRunsDatabase({ ...options, dryRun: true });
    expect(preview).toMatchObject({ runs: 1, events: 1, removedLogDirs: 0 });
    expect(snapshot()).toEqual(before);
    expect(rowOf("r1")).not.toBeNull();
    expect(existsSync(logDir)).toBe(true);
  });

  test("removes the purged runs with their log directories, and keeps what --keep-failed protects", () => {
    const root = tempDir();
    const passed = seed("passed", root);
    const failed = seed("failed", root, "FAIL", "T-2");
    const cleaning = cleanRunsDatabase({ ...options, keepFailed: true });
    expect(cleaning).toMatchObject({ runs: 1, removedLogDirs: 1, projectRoots: [root] });
    expect(rowOf("passed")).toBeNull();
    expect(existsSync(passed)).toBe(false);
    expect(rowOf("failed")).not.toBeNull();
    expect(existsSync(failed)).toBe(true);
  });

  test("without --with-logs the log directories stay on disk", () => {
    const logDir = seed("r1", tempDir());
    expect(cleanRunsDatabase({ ...options, withLogs: false })).toMatchObject({ runs: 1, removedLogDirs: 0 });
    expect(rowOf("r1")).toBeNull();
    expect(existsSync(logDir)).toBe(true);
  });

  test("--missing-projects purges only the projects gone from the disk", () => {
    const kept = tempDir();
    const gone = tempDir();
    seed("kept", kept);
    seed("gone", gone);
    rmSync(gone, { recursive: true, force: true });
    expect(cleanRunsDatabase({ ...options, missingProjects: true }).runs).toBe(1);
    expect(rowOf("gone")).toBeNull();
    expect(rowOf("kept")).not.toBeNull();
  });

  test("leaves a machine without a runs database without one", () => {
    expect(cleanRunsDatabase(options).runs).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
  });
});
