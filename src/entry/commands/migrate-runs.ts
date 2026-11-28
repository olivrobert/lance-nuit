//
// One-shot import of the runs recorded before the runs database (see
// `legacy-runs.ts` for the files read). Each project goes through the same
// writer as `import-runs`, so a replay changes nothing, a run updated since in
// the database is never regressed, and the database `latest` stays with the
// most recent run. The report compares what the files hold with what the
// database holds for the same runs. `--dry-run` imports inside a transaction it
// rolls back.

import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { RunnerArgs } from "../cli-options.js";
import {
  type BundleRun,
  importBundleRun,
  readRunRow,
  resolveProjectRoot,
  resolveRunsDbPath,
  withRunsDb,
  writeStoredScan,
} from "../../run/index.js";
import { userKitDir } from "../../shared/env/kit-paths.js";
import { log } from "../../shared/runtime/logging.js";
import {
  findLegacyProjects,
  type LegacyIgnored,
  type LegacyProjectRuns,
  type LegacyReadState,
  readLegacyOrigins,
  readLegacyProject,
} from "./legacy-runs.js";
import type { RunnerCommand } from "./runner-command.js";
import { errorMessage } from "./shared.js";

type MigrateRunsArgs = Pick<RunnerArgs, "roots" | "dryRun">;

export interface MigrateRunsOptions {
  /** Directories searched for projects; none searches the current directory. */
  readonly roots?: readonly string[];
  readonly dryRun?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunTotals {
  readonly runs: number;
  readonly costUsd: number;
}

export interface ProjectMigration {
  readonly projectRoot: string;
  readonly directories: readonly string[];
  readonly imported: number;
  readonly historyOnly: number;
  readonly ignored: readonly LegacyIgnored[];
  readonly scans: number;
  readonly files: RunTotals;
  readonly database: RunTotals;
}

const ROLLBACK = Symbol("dry run");

/** `fn` in one write transaction, rolled back when `dryRun`. */
function inTransaction<T>(db: Database, dryRun: boolean, fn: () => T): T {
  let result: T | undefined;
  try {
    db.transaction(() => {
      result = fn();
      if (dryRun) throw ROLLBACK;
    }).immediate();
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
  return result as T;
}

function totalsOf(costs: readonly (number | null)[]): RunTotals {
  return { runs: costs.length, costUsd: costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0) };
}

function mergeReads(reads: readonly LegacyProjectRuns[]): LegacyProjectRuns {
  return {
    runs: reads.flatMap((read) => read.runs),
    historyOnly: reads.flatMap((read) => read.historyOnly),
    scans: reads.flatMap((read) => read.scans),
    ignored: reads.flatMap((read) => read.ignored),
  };
}

function importProject(db: Database, projectRoot: string, directories: string[], read: LegacyProjectRuns) {
  const ignored = [...read.ignored];
  const importAll = (runs: readonly BundleRun[]): number => {
    let written = 0;
    for (const run of runs) {
      if (importBundleRun(db, run).kind === "skipped") {
        ignored.push({ path: run.logDir ?? run.runId, reason: "the database holds a more recent state of this run" });
      } else written += 1;
    }
    return written;
  };
  const imported = importAll(read.runs);
  const historyOnly = importAll(read.historyOnly);
  for (const scan of read.scans) writeStoredScan(db, scan);
  const runs = [...read.runs, ...read.historyOnly];
  const stored = runs.map((run) => readRunRow(db, run.runId)).filter((row) => row !== null);
  return {
    projectRoot,
    directories,
    imported,
    historyOnly,
    ignored,
    scans: read.scans.length,
    files: totalsOf(runs.map((run) => run.metrics.costUsd)),
    database: totalsOf(stored.map((row) => row.metrics.costUsd)),
  };
}

/** Project directories found under `roots`, grouped by the canonical root their runs are stored under. */
function projectsByRoot(roots: readonly string[], userKit: string | null): Map<string, string[]> {
  const byRoot = new Map<string, string[]>();
  for (const dir of findLegacyProjects(roots, userKit)) {
    const root = resolveProjectRoot(dir);
    byRoot.set(root, [...(byRoot.get(root) ?? []), dir]);
  }
  return byRoot;
}

export function migrateRuns(options: MigrateRunsOptions = {}): ProjectMigration[] {
  const env = options.env ?? process.env;
  const dryRun = options.dryRun ?? false;
  const userKit = userKitDir(env);
  const origins = readLegacyOrigins(userKit);
  const state: LegacyReadState = { seenFiles: new Set(), importedRunIds: new Set() };
  const projects = projectsByRoot(options.roots?.length ? options.roots : [process.cwd()], userKit);
  if (projects.size === 0) return [];

  const path = resolveRunsDbPath({ env });
  // A dry run against a database that does not exist yet simulates on an empty one instead of creating it.
  const target = dryRun && (!path || (path !== ":memory:" && !existsSync(path))) ? { path: ":memory:" } : { env };
  return withRunsDb(target, (db) =>
    [...projects].map(([projectRoot, directories]) => {
      const read = mergeReads(directories.map((dir) => readLegacyProject(dir, projectRoot, origins, state)));
      return inTransaction(db, dryRun, () => importProject(db, projectRoot, directories, read));
    }),
  );
}

function money(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? text
  );
}

export function renderMigration(projects: readonly ProjectMigration[], dryRun: boolean): string {
  const lines: string[] = [];
  for (const project of projects) {
    const { files, database } = project;
    const agree = files.runs === database.runs && Math.abs(files.costUsd - database.costUsd) < 0.005;
    lines.push(`${project.projectRoot}${dryRun ? " (dry run, nothing written)" : ""}`);
    lines.push(
      `  runs imported: ${project.imported}, history only: ${project.historyOnly}, ignored: ${project.ignored.length}, scans: ${project.scans}`,
    );
    lines.push(
      `  files: ${files.runs} run(s), ${money(files.costUsd)}  database: ${database.runs} run(s), ${money(database.costUsd)}${agree ? "" : "  (differs)"}`,
    );
    for (const { path, reason } of project.ignored) lines.push(`  ignored ${path}: ${firstLine(reason)}`);
  }
  return lines.join("\n");
}

export const migrateRunsCommand: RunnerCommand = {
  id: "migrate-runs",
  flag: "--migrate-runs",
  key: "migrateRuns",
  label: "lancenuit migrate-runs",
  desc: "Import the runs recorded in files before the runs database, leaving the files in place (--root / --dry-run).",
  run(args: MigrateRunsArgs): number {
    try {
      const projects = migrateRuns({ ...(args.roots ? { roots: args.roots } : {}), dryRun: args.dryRun });
      log(
        projects.length > 0 ? renderMigration(projects, args.dryRun) : "No project with a .lance-nuit directory found.",
      );
      return 0;
    } catch (error) {
      log(`migrate-runs: ${errorMessage(error)}`);
      return 1;
    }
  },
};
