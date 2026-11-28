import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listScans, readRunEventRows, readRunRow, withRunsDb } from "../../run/db/index.js";
import { migrateRuns, renderMigration } from "./migrate-runs.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  project: string;
  env: NodeJS.ProcessEnv;
  dbPath: string;
  runsDir: string;
}

function snapshot(runId: string, updatedAt: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 2,
    runId,
    name: "dev",
    pipeline: "dev",
    ticket: "X-1",
    status: "PASS",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt,
    steps: [
      { id: "build", status: "done", retries: 0, attempts: [], control: { duration_ms: 1, total_cost_usd: 1.25 } },
    ],
    ...extra,
  });
}

function writeRun(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
}

/** A project as a release before the runs database left it. */
function legacyFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lancenuit-migrate-")));
  dirs.push(root);
  const project = join(root, "repo");
  const kit = join(project, ".lance-nuit");
  const runsDir = join(kit, "work-items", "X-1", "runs", "dev");

  writeRun(join(runsDir, "run-a"), {
    "state.json": snapshot("run-a", "2026-10-02T00:00:00.000Z"),
    "events.jsonl": [
      JSON.stringify({ ts: "t1", type: "run.started", runId: "run-a" }),
      "{ truncated",
      JSON.stringify({ ts: "t2", type: "run.finished", runId: "run-a" }),
    ].join("\n"),
    "closure.json": JSON.stringify({ closedAt: "c", closedBy: "me", runUpdatedAt: "2026-10-02T00:00:00.000Z" }),
  });
  writeRun(join(runsDir, "run-b"), { "state.json": snapshot("run-b", "2026-10-01T12:00:00.000Z") });
  writeRun(join(runsDir, "run-broken"), { "state.json": "{ not json" });
  symlinkSync("run-a", join(runsDir, "latest"));
  writeRun(join(kit, "runs", "quick", "run-c"), {
    "state.json": snapshot("run-c", "2026-10-03T00:00:00.000Z", {
      pipeline: "quick",
      name: "quick",
      ticket: undefined,
    }),
  });

  const history = join(kit, "pipeline-history");
  writeRun(history, {
    "runs.jsonl": [
      JSON.stringify({ runId: "run-a", pipeline: "dev", branch: "main", commit: "abc123" }),
      JSON.stringify({
        runId: "run-old",
        pipeline: "dev",
        ticket: "X-0",
        status: "FAIL",
        startedAt: "2026-09-01T00:00:00.000Z",
        endedAt: "2026-09-01T00:10:00.000Z",
        costUsd: 0.5,
        totals: { in: 10, out: 20, cacheRead: 30, cacheWrite: 40 },
        branch: "night/X-0",
      }),
    ].join("\n"),
  });
  writeRun(join(history, "scans"), {
    "20261001T000000000Z-dev-aaaaaaaa.json": JSON.stringify({
      version: 1,
      pipeline: "dev",
      provider: "fake",
      project: "PROJ",
      queue: "bugTodo",
      startedAt: "2026-10-01T00:00:00.000Z",
      finishedAt: null,
      limit: null,
      discovered: null,
      tickets: {},
      abort: null,
    }),
  });

  const userKit = join(root, "user-kit");
  writeRun(join(userKit, "run-origins"), {
    "run-a.json": JSON.stringify({ origin: "chief", runId: "run-a", runDir: "x", recordedAt: "y" }),
  });

  const dbPath = join(root, "runs.sqlite");
  return { root, project, runsDir, dbPath, env: { ...process.env, PIPELINE_HOME: userKit, LANCENUIT_DB: dbPath } };
}

function rows(fixture: Fixture, runIds: string[]) {
  return withRunsDb({ path: fixture.dbPath }, (db) => runIds.map((runId) => readRunRow(db, runId)));
}

test("a dry run reports what it would import and writes nothing", () => {
  const fixture = legacyFixture();
  const [project] = migrateRuns({ roots: [fixture.root], dryRun: true, env: fixture.env });

  expect(project).toMatchObject({ projectRoot: fixture.project, imported: 3, historyOnly: 1, scans: 1 });
  expect(project?.ignored.map((entry) => entry.path)).toEqual([join(fixture.runsDir, "run-broken", "state.json")]);
  expect(project?.files).toEqual({ runs: 4, costUsd: 4.25 });
  expect(project?.database).toEqual(project?.files);
  expect(existsSync(fixture.dbPath)).toBe(false);
  expect(renderMigration(project ? [project] : [], true)).toContain("dry run, nothing written");
});

test("the former files become rows: snapshot, latest, closure, journal, origin, history-only run, scan", () => {
  const fixture = legacyFixture();
  const stateBefore = readFileSync(join(fixture.runsDir, "run-a", "state.json"), "utf-8");
  const [project] = migrateRuns({ roots: [fixture.root], env: fixture.env });

  expect(project).toMatchObject({ imported: 3, historyOnly: 1 });
  expect(project?.database).toEqual(project?.files);

  const [a, b, c, old] = rows(fixture, ["run-a", "run-b", "run-c", "run-old"]);
  expect(a).toMatchObject({
    projectRoot: fixture.project,
    projectName: "repo",
    isLatest: true,
    origin: "chief",
    branch: "main",
    commitSha: "abc123",
    closure: { closedBy: "me" },
    logDir: join(fixture.runsDir, "run-a"),
    metrics: { costUsd: 1.25 },
  });
  expect(b?.isLatest).toBe(false);
  expect(c).toMatchObject({ ticket: null, pipeline: "quick", historyOnly: false });
  expect(old).toMatchObject({
    historyOnly: true,
    ticket: "X-0",
    status: "FAIL",
    isLatest: false,
    branch: "night/X-0",
    metrics: { costUsd: 0.5, durationMs: 600_000, tokensInput: 10, tokensCacheWrite: 40 },
  });
  expect(JSON.parse(old?.stateJson ?? "{}")).toMatchObject({ runId: "run-old", steps: [] });

  const events = withRunsDb({ path: fixture.dbPath }, (db) => readRunEventRows(db, "run-a"));
  expect(events.map((event) => [event.seq, event.type])).toEqual([
    [1, "run.started"],
    [2, "run.finished"],
  ]);
  const scans = withRunsDb({ path: fixture.dbPath }, (db) => listScans(db, fixture.project));
  expect(scans.map((scan) => scan.scanId)).toEqual(["20261001T000000000Z-dev-aaaaaaaa"]);

  expect(readFileSync(join(fixture.runsDir, "run-a", "state.json"), "utf-8")).toBe(stateBefore);
  expect(readlinkSync(join(fixture.runsDir, "latest"))).toBe("run-a");
  expect(existsSync(join(fixture.runsDir, "run-a", "events.jsonl"))).toBe(true);
});

test("a second migration changes nothing", () => {
  const fixture = legacyFixture();
  const ids = ["run-a", "run-b", "run-c", "run-old"];
  migrateRuns({ roots: [fixture.root], env: fixture.env });
  const first = rows(fixture, ids);

  migrateRuns({ roots: [fixture.root], env: fixture.env });

  expect(rows(fixture, ids)).toEqual(first);
  expect(withRunsDb({ path: fixture.dbPath }, (db) => readRunEventRows(db, "run-a"))).toHaveLength(2);
  expect(withRunsDb({ path: fixture.dbPath }, (db) => listScans(db))).toHaveLength(1);
});

test("a dry run against an existing database leaves it as it was", () => {
  const fixture = legacyFixture();
  migrateRuns({ roots: [fixture.root], env: fixture.env });
  writeRun(join(fixture.runsDir, "run-d"), { "state.json": snapshot("run-d", "2026-10-04T00:00:00.000Z") });

  const [project] = migrateRuns({ roots: [fixture.root], dryRun: true, env: fixture.env });

  expect(project?.imported).toBe(4);
  expect(rows(fixture, ["run-d"])).toEqual([null]);
});

test("a run the database updated since the files is reported ignored, not regressed", () => {
  const fixture = legacyFixture();
  migrateRuns({ roots: [fixture.root], env: fixture.env });
  writeFileSync(join(fixture.runsDir, "run-b", "state.json"), snapshot("run-b", "2026-09-01T00:00:00.000Z"));

  const [project] = migrateRuns({ roots: [fixture.root], env: fixture.env });

  expect(project?.ignored.map((entry) => entry.reason)).toContain("the database holds a more recent state of this run");
  expect(rows(fixture, ["run-b"])[0]?.updatedAt).toBe("2026-10-01T12:00:00.000Z");
});

test("no project under the roots imports nothing", () => {
  const empty = realpathSync(mkdtempSync(join(tmpdir(), "lancenuit-migrate-empty-")));
  dirs.push(empty);
  expect(migrateRuns({ roots: [empty], env: { ...process.env, LANCENUIT_DB: join(empty, "db.sqlite") } })).toEqual([]);
  expect(existsSync(join(empty, "db.sqlite"))).toBe(false);
});
