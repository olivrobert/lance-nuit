//
// Operating the runs database as a whole: `db backup` copies it hot, `db rebind`
// follows a project moved on disk, `clean --db` purges old finished runs. Like the
// other runs database commands they take neither the project lock nor the git
// guard: every write is one transaction that serializes with the runners.

import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { RunnerArgs } from "../cli-options.js";
import {
  awaitsHuman,
  backupRunsDb,
  type LatestConflict,
  previewRunsPurge,
  purgeRuns,
  type RebindOutcome,
  rebindProjectRoot,
  resolveProjectRoot,
  resolveRunsDbPath,
  type RunsPurge,
  VERDICT_STATUSES,
  withRunsDb,
} from "../../run/index.js";
import { defaultIsAlive } from "../../shared/env/lock.js";
import { parseAge } from "../../shared/lib/durations.js";
import { log } from "../../shared/runtime/logging.js";
import type { RunnerCommand } from "./runner-command.js";
import { errorMessage } from "./shared.js";

type DbBackupArgs = Pick<RunnerArgs, "ticket">;
type DbRebindArgs = Pick<RunnerArgs, "ticket" | "rebindTo">;
type DbCleanArgs = Pick<
  RunnerArgs,
  "olderThan" | "projects" | "keepFailed" | "missingProjects" | "withLogs" | "dryRun"
>;

function isHolderAlive(pid: number, pidStart: string | null): boolean {
  return defaultIsAlive(pid, pidStart ?? undefined);
}

/** The database file, or `null` on a machine that never recorded a run. */
function existingRunsDbPath(): string | null {
  const path = resolveRunsDbPath();
  return path && path !== ":memory:" && existsSync(path) ? path : null;
}

/** Write a consistent copy of the runs database to `target`, never over an existing file. */
export function backupRunsDatabase(target: string): string {
  const path = resolve(target);
  if (existsSync(path)) throw new Error(`${path} already exists: a backup never overwrites a file.`);
  const source = existingRunsDbPath();
  if (!source) throw new Error(`no runs database at ${resolveRunsDbPath() ?? "(unresolved path)"}.`);
  mkdirSync(dirname(path), { recursive: true });
  withRunsDb({ path: source, readonly: true }, (db) => backupRunsDb(db, path));
  return path;
}

/** The root runners store a project under: the git main worktree, symlinks resolved. */
function newProjectRoot(path: string): string {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new Error(`${absolute} does not exist: move the project before rebinding it.`);
  const real = realpathSync(absolute);
  const root = resolveProjectRoot(real);
  if (root !== real) throw new Error(`${real} is not a project root: its runs are stored under ${root}.`);
  return root;
}

export interface Rebinding {
  readonly from: string;
  readonly to: string;
  readonly outcome: RebindOutcome;
}

/** Move the runs and scans stored under `oldRoot`, nested projects included, to `newRoot`. */
export function rebindRunsDatabase(oldRoot: string, newRoot: string): Rebinding {
  const from = resolve(oldRoot);
  const to = newProjectRoot(newRoot);
  if (from === "/") throw new Error("the old root cannot be /.");
  if (to === from || to.startsWith(`${from}/`)) {
    throw new Error(`${to} is ${to === from ? "" : "inside "}the old root ${from}: nothing to move.`);
  }
  const path = existingRunsDbPath();
  const outcome: RebindOutcome = path
    ? withRunsDb({ path }, (db) => rebindProjectRoot(db, { from, to }, isHolderAlive))
    : { kind: "rebound", runs: 0, scans: 0 };
  return { from, to, outcome };
}

function renderConflict(conflict: LatestConflict): string {
  return `  ${conflict.pipeline}${conflict.ticket ? ` (${conflict.ticket})` : ""} already selected under ${conflict.projectRoot}`;
}

export interface DbCleanOptions {
  readonly olderThan: string;
  readonly projects?: readonly string[];
  readonly keepFailed: boolean;
  readonly missingProjects: boolean;
  /** Also remove the log directories of the purged runs. Off by default: a copy
   *  of the database (`LANCENUIT_DB`) points at the same directories as the original. */
  readonly withLogs: boolean;
  readonly dryRun: boolean;
  readonly now?: number;
}

export interface DbCleaning extends RunsPurge {
  readonly removedLogDirs: number;
}

function projectRootOf(path: string): string {
  const absolute = resolve(path);
  return existsSync(absolute) ? resolveProjectRoot(absolute) : absolute;
}

/** Remove the log directory of each purged run; only a directory named after its run is touched. */
function removeLogDirs(logDirs: RunsPurge["logDirs"]): number {
  let removed = 0;
  for (const { runId, logDir } of logDirs) {
    if (basename(logDir) !== runId || !existsSync(logDir)) continue;
    try {
      rmSync(logDir, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      log.warn(`Could not remove ${logDir}: ${errorMessage(error)}`);
    }
  }
  return removed;
}

/**
 * Purge the finished runs older than `olderThan`, whole lineages only, with their
 * journals, locks, and with `withLogs` their log directories, and the scans
 * finished before the same instant. A run still held by a live process or without a verdict is kept with
 * its whole lineage; `--keep-failed` also keeps what a person may still resume.
 */
export function cleanRunsDatabase(options: DbCleanOptions): DbCleaning {
  const criteria = {
    statuses: VERDICT_STATUSES.filter((status) => !(options.keepFailed && awaitsHuman(status))),
    beforeMs: (options.now ?? Date.now()) - parseAge(options.olderThan),
    ...(options.projects?.length ? { projectRoots: options.projects.map(projectRootOf) } : {}),
    ...(options.missingProjects ? { projectGone: (root: string) => !existsSync(root) } : {}),
    isAlive: isHolderAlive,
  };
  const path = existingRunsDbPath();
  if (!path) return { runs: 0, events: 0, scans: 0, projectRoots: [], logDirs: [], removedLogDirs: 0 };
  if (options.dryRun) {
    return { ...withRunsDb({ path, readonly: true }, (db) => previewRunsPurge(db, criteria)), removedLogDirs: 0 };
  }
  const purge = withRunsDb({ path }, (db) => purgeRuns(db, criteria));
  return { ...purge, removedLogDirs: options.withLogs ? removeLogDirs(purge.logDirs) : 0 };
}

function logDirsLine(cleaning: DbCleaning, options: Pick<DbCleanOptions, "withLogs" | "dryRun">): string {
  const count = cleaning.logDirs.length;
  if (!options.withLogs) return `log directories kept on disk: ${count} (--with-logs removes them)`;
  return options.dryRun ? `log directories to remove: ${count}` : `log directories removed: ${cleaning.removedLogDirs}`;
}

export function renderDbCleaning(cleaning: DbCleaning, options: Pick<DbCleanOptions, "withLogs" | "dryRun">): string {
  const lines = [
    `${options.dryRun ? "would purge" : "purged"} runs: ${cleaning.runs} (events: ${cleaning.events}), scans: ${cleaning.scans}`,
    logDirsLine(cleaning, options),
    ...cleaning.projectRoots.map((root) => `  ${root}`),
  ];
  if (options.dryRun) lines.push("dry run: nothing written.");
  return lines.join("\n");
}

export const dbBackupCommand: RunnerCommand = {
  id: "db-backup",
  flag: "--db-backup",
  key: "dbBackup",
  label: "lancenuit db backup <file>",
  desc: "Write a consistent copy of the runs database, never over an existing file.",
  run(args: DbBackupArgs): number {
    if (!args.ticket) {
      log("db backup: give the file to write.");
      return 1;
    }
    try {
      log(`runs database copied to ${backupRunsDatabase(args.ticket)}`);
      return 0;
    } catch (error) {
      log(`db backup: ${errorMessage(error)}`);
      return 1;
    }
  },
};

/** Tell the user what the rebind did, or why it moved nothing; the exit code. */
export function reportRebinding({ from, to, outcome }: Rebinding): number {
  if (outcome.kind === "held") {
    log(`db rebind: a live runner holds ${outcome.runIds.join(", ")}; rebind once it ends.`);
    return 1;
  }
  if (outcome.kind === "conflict") {
    log(`db rebind: ${to} already has its own latest runs; nothing moved.`);
    for (const conflict of outcome.conflicts) log(renderConflict(conflict));
    return 1;
  }
  log(`rebound ${from} -> ${to}: runs ${outcome.runs}, scans ${outcome.scans}`);
  if (existsSync(from)) log.warn(`${from} still exists: runs started there are stored under it again.`);
  return 0;
}

export const dbRebindCommand: RunnerCommand = {
  id: "db-rebind",
  flag: "--db-rebind",
  key: "dbRebind",
  label: "lancenuit db rebind <old-root> <new-root>",
  desc: "Move the runs and scans of a project moved on disk to its new root, in one transaction.",
  run(args: DbRebindArgs): number {
    if (!args.ticket || !args.rebindTo) {
      log("db rebind: give the old and the new project root.");
      return 1;
    }
    try {
      return reportRebinding(rebindRunsDatabase(args.ticket, args.rebindTo));
    } catch (error) {
      log(`db rebind: ${errorMessage(error)}`);
      return 1;
    }
  },
};

/** `clean --db`, run by the `clean` command when `--db` is given. */
export function runDbClean(args: DbCleanArgs): number {
  if (!args.olderThan) {
    log("clean --db requires --older-than <age>.");
    return 1;
  }
  try {
    const cleaning = cleanRunsDatabase({
      olderThan: args.olderThan,
      ...(args.projects ? { projects: args.projects } : {}),
      keepFailed: args.keepFailed,
      missingProjects: args.missingProjects,
      withLogs: args.withLogs,
      dryRun: args.dryRun,
    });
    log(renderDbCleaning(cleaning, args));
    return 0;
  } catch (error) {
    log(`clean --db: ${errorMessage(error)}`);
    return 1;
  }
}
