import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  LANCENUIT_DB_ENV,
  openRunsDb,
  RUNS_DB_FILENAME,
  resolveRunsDbPath,
  SIGNAL_BUSY_TIMEOUT_MS,
  withRunsDb,
} from "./connection.js";
import { FutureSchemaVersionError, SUPPORTED_SCHEMA_VERSION } from "./schema.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveRunsDbPath", () => {
  test("respects explicit path > LANCENUIT_DB > PIPELINE_HOME precedence", () => {
    const env: NodeJS.ProcessEnv = {
      [LANCENUIT_DB_ENV]: "/tmp/custom-runs.sqlite",
      PIPELINE_HOME: "/tmp/custom-home",
    };

    expect(resolveRunsDbPath({ path: ":memory:", env })).toBe(":memory:");
    expect(resolveRunsDbPath({ path: "./local.sqlite", env })).toBe(resolve("./local.sqlite"));
    expect(resolveRunsDbPath({ env })).toBe(resolve("/tmp/custom-runs.sqlite"));
    expect(resolveRunsDbPath({ env: { [LANCENUIT_DB_ENV]: ":memory:", PIPELINE_HOME: "/tmp/custom-home" } })).toBe(
      ":memory:",
    );
    expect(resolveRunsDbPath({ env: { PIPELINE_HOME: "/tmp/custom-home" } })).toBe(
      join(resolve("/tmp/custom-home"), RUNS_DB_FILENAME),
    );
  });
});

describe("openRunsDb and withRunsDb", () => {
  test("opens :memory: database with schema migrated and foreign_keys enabled", () => {
    const result = withRunsDb({ path: ":memory:", busyTimeoutMs: SIGNAL_BUSY_TIMEOUT_MS }, (db) => {
      const fk = db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get();
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
      const timeout = db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get();
      return { fk: fk?.foreign_keys, version: version?.user_version, timeout: timeout?.timeout };
    });

    expect(result).toEqual({
      fk: 1,
      version: SUPPORTED_SCHEMA_VERSION,
      timeout: SIGNAL_BUSY_TIMEOUT_MS,
    });
  });

  test("creates parent directories and enables WAL mode for file-backed databases", () => {
    const dir = makeTempDir("ln-db-conn-");
    const dbPath = join(dir, "nested", "sub", "runs.sqlite");

    const pragmas = withRunsDb({ path: dbPath }, (db) => {
      const journalMode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
      const sync = db.query<{ synchronous: number }, []>("PRAGMA synchronous").get();
      const fk = db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get();
      const timeout = db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get();
      return {
        journalMode: journalMode?.journal_mode?.toLowerCase(),
        synchronous: sync?.synchronous,
        foreignKeys: fk?.foreign_keys,
        busyTimeout: timeout?.timeout,
      };
    });

    expect(existsSync(dbPath)).toBe(true);
    expect(pragmas).toEqual({
      journalMode: "wal",
      synchronous: 1, // NORMAL
      foreignKeys: 1,
      busyTimeout: DEFAULT_BUSY_TIMEOUT_MS,
    });
  });

  test("readonly mode allows reads, refuses writes, and rejects future user_version", () => {
    const dir = makeTempDir("ln-db-ro-");
    const dbPath = join(dir, "runs.sqlite");

    withRunsDb({ path: dbPath }, (db) => {
      db.query("INSERT INTO runs (run_id, project_root, project_name, state_json) VALUES (?, ?, ?, ?)").run(
        "r1",
        "/repo/a",
        "a",
        JSON.stringify({ pipeline: "dev" }),
      );
    });

    withRunsDb({ path: dbPath, readonly: true }, (db) => {
      const row = db.query<{ run_id: string }, []>("SELECT run_id FROM runs").get();
      expect(row?.run_id).toBe("r1");

      expect(() =>
        db
          .query("INSERT INTO runs (run_id, project_root, project_name, state_json) VALUES (?, ?, ?, ?)")
          .run("r2", "/repo/a", "a", JSON.stringify({ pipeline: "dev" })),
      ).toThrow();
    });

    // Bump user_version beyond supported and verify readonly rejects it.
    const raw = new Database(dbPath);
    try {
      raw.exec("PRAGMA user_version = 99");
    } finally {
      raw.close();
    }

    expect(() => openRunsDb({ path: dbPath, readonly: true })).toThrow(FutureSchemaVersionError);
  });

  // The start barrier makes the three first opens collide for sure: staggered
  // cold boots used to hide the journal mode switch answering SQLITE_BUSY. The
  // timeout bounds the boots on a loaded machine, not the writes.
  test("supports concurrent writes from 3 Bun subprocesses under WAL without SQLITE_BUSY", async () => {
    const dir = makeTempDir("ln-db-wal-");
    const dbPath = join(dir, "concurrent.sqlite");
    const connectionModule = join(import.meta.dir, "connection.ts");

    const workerScript = `
      import { withRunsDb } from ${JSON.stringify(connectionModule)};
      const dbPath = process.argv[1];
      const workerId = process.argv[2];
      const count = Number(process.argv[3]);
      process.stdout.write("ready\\n");
      await Bun.stdin.text();
      for (let i = 0; i < count; i += 1) {
        withRunsDb({ path: dbPath }, (db) => {
          db.exec("BEGIN IMMEDIATE");
          try {
            db.query(
              "INSERT INTO runs (run_id, project_root, project_name, state_json) VALUES (?, ?, ?, ?)"
            ).run(
              workerId + "-" + i,
              "/repo/concurrent",
              "concurrent",
              JSON.stringify({ pipeline: "stress", status: "DONE" }),
            );
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        });
      }
    `;

    const writesPerWorker = 20;
    const workers = [0, 1, 2].map((index) =>
      Bun.spawn([process.execPath, "-e", workerScript, dbPath, `w${index}`, String(writesPerWorker)], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );

    await Promise.all(workers.map((proc) => proc.stdout.getReader().read()));
    for (const proc of workers) proc.stdin.end();

    const results = await Promise.all(
      workers.map(async (proc) => {
        const exitCode = await proc.exited;
        const stderr = await new Response(proc.stderr).text();
        return { exitCode, stderr };
      }),
    );

    for (const res of results) {
      expect(res.stderr).not.toContain("SQLITE_BUSY");
      expect(res.exitCode).toBe(0);
    }

    const total = withRunsDb({ path: dbPath, readonly: true }, (db) => {
      return db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM runs").get()?.c ?? 0;
    });
    expect(total).toBe(3 * writesPerWorker);
  }, 60_000);
});

test("applySignalBusyTimeout: every later connection of the process waits briefly", async () => {
  // Process-wide on purpose, so it runs in a child: this test process keeps the default.
  const script = [
    `import { openRunsDb, applySignalBusyTimeout } from ${JSON.stringify(join(import.meta.dir, "connection.ts"))};`,
    'const timeout = () => openRunsDb({ path: ":memory:" }).query("PRAGMA busy_timeout").get();',
    "const before = timeout();",
    "applySignalBusyTimeout();",
    "console.log(JSON.stringify([before, timeout()]));",
  ].join("\n");
  const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe", env: process.env });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(err).toBe("");
  const [before, after] = JSON.parse(out) as Array<Record<string, number>>;
  expect(Object.values(before!)).toEqual([DEFAULT_BUSY_TIMEOUT_MS]);
  expect(Object.values(after!)).toEqual([SIGNAL_BUSY_TIMEOUT_MS]);
});
