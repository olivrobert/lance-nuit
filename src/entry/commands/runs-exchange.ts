//
// Moving runs between machines without moving the database: `export-runs` writes
// the runs bundle of the projects asked for, `import-runs` merges one into this
// machine's database. The night VM exports its runs this way and the host
// imports them, its project moved under the host's directory with
// `--remap-project`. A bundle is untrusted: the format checks it, the run record
// judges every snapshot, and the figures are recomputed from the snapshot.

import { existsSync, realpathSync, statSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RunnerArgs } from "../cli-options.js";
import {
  type BundleRun,
  bundleMetrics,
  diagnoseRunSnapshotText,
  exportRunsBundle,
  importRunsBundle,
  MAX_RUNS_BUNDLE_BYTES,
  type ProjectRemap,
  parseRunsBundle,
  type RunsBundle,
  RunsBundleError,
  type RunsBundleImport,
  remapRunsBundle,
  resolveProjectRoot,
  resolveRunsDbPath,
  runMetrics,
  serializeRunsBundle,
  withRunsDb,
} from "../../run/index.js";
import { writeFileAtomic } from "../../shared/lib/atomic-write.js";
import { log } from "../../shared/runtime/logging.js";
import type { RunnerCommand } from "./runner-command.js";
import { errorMessage, writeStdout } from "./shared.js";

type ExportRunsArgs = Pick<RunnerArgs, "projects" | "since" | "out">;
type ImportRunsArgs = Pick<RunnerArgs, "ticket" | "remapProjects">;

export interface ExportRunsOptions {
  /** Project paths, each resolved to its canonical root; none exports every project. */
  readonly projects?: readonly string[];
  /** ISO instant: keep the runs updated since then. */
  readonly since?: string;
}

/** The bundle of the runs asked for; an absent database exports an empty one. */
export function exportRuns(options: ExportRunsOptions = {}): RunsBundle {
  const projectRoots = options.projects?.length
    ? options.projects.map((project) => resolveProjectRoot(resolve(project)))
    : undefined;
  const bundleOptions = {
    ...(projectRoots ? { projectRoots } : {}),
    ...(options.since !== undefined ? { since: options.since } : {}),
  };
  const path = resolveRunsDbPath();
  // Exporting must not create a database on a machine that never ran anything.
  const source = path && path !== ":memory:" && existsSync(path) ? { path, readonly: true } : { path: ":memory:" };
  return withRunsDb(source, (db) => exportRunsBundle(db, bundleOptions));
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** `<from>=<to>`, both made absolute; `to` is where the project lives on this machine. */
export function parseProjectRemap(text: string): ProjectRemap {
  const separator = text.indexOf("=");
  const from = separator > 0 ? text.slice(0, separator).trim() : "";
  const to = separator > 0 ? text.slice(separator + 1).trim() : "";
  if (!from || !to) throw new RunsBundleError(`--remap-project expects <from>=<to> (received: ${text})`);
  return { from: resolve(from), to: canonicalPath(to) };
}

/** A full snapshot must be one the run record reads; its figures are the record's, not the bundle's. */
function judgedRun(run: BundleRun): BundleRun {
  if (run.historyOnly) return run;
  const diagnostic = diagnoseRunSnapshotText(JSON.stringify(run.state), run.runId);
  if (diagnostic.kind !== "valid") {
    const reason = diagnostic.kind === "absent" ? "missing" : diagnostic.diagnostic;
    throw new RunsBundleError(`run ${run.runId}: snapshot rejected (${reason})`);
  }
  return { ...run, metrics: bundleMetrics(runMetrics(diagnostic.snapshot)) };
}

/** Judge the whole bundle, then import it in one transaction: nothing lands from a bundle with one bad run. */
export function importRuns(file: string, remaps: readonly ProjectRemap[] = []): RunsBundleImport {
  if (statSync(file).size > MAX_RUNS_BUNDLE_BYTES) {
    throw new RunsBundleError(`bundle larger than ${MAX_RUNS_BUNDLE_BYTES} bytes`);
  }
  const bundle = remapRunsBundle(parseRunsBundle(readFileSync(file, "utf-8")), remaps);
  const runs = bundle.runs.map(judgedRun);
  return withRunsDb({}, (db) => importRunsBundle(db, { runs, scans: bundle.scans }));
}

export function renderImportSummary(summary: RunsBundleImport): string {
  const imported = summary.inserted + summary.updated;
  return `imported runs: ${imported} (updated ${summary.updated}, skipped ${summary.skipped}), events: ${summary.events}, scans: ${summary.scans}`;
}

export const exportRunsCommand: RunnerCommand = {
  id: "export-runs",
  flag: "--export-runs",
  key: "exportRuns",
  label: "lancenuit export-runs",
  desc: "Write the runs, journals and scans of the database as a JSON bundle (--project / --since / --out).",
  async run(args: ExportRunsArgs): Promise<number> {
    if (args.since !== undefined && !Number.isFinite(Date.parse(args.since))) {
      log(`--since: expected an ISO date or instant (received: ${args.since})`);
      return 1;
    }
    try {
      const bundle = exportRuns({
        ...(args.projects ? { projects: args.projects } : {}),
        ...(args.since !== undefined ? { since: args.since } : {}),
      });
      const text = serializeRunsBundle(bundle);
      if (args.out) writeFileAtomic(resolve(args.out), text);
      else await writeStdout(text);
      log(`exported runs: ${bundle.runs.length}, scans: ${bundle.scans.length}`);
      return 0;
    } catch (error) {
      log(`export-runs: ${errorMessage(error)}`);
      return 1;
    }
  },
};

export const importRunsCommand: RunnerCommand = {
  id: "import-runs",
  flag: "--import-runs",
  key: "importRuns",
  label: "lancenuit import-runs <file>",
  desc: "Merge a runs bundle into the database, never regressing a run updated here since (--remap-project).",
  run(args: ImportRunsArgs): number {
    if (!args.ticket) {
      log("import-runs: give the bundle file to import.");
      return 1;
    }
    try {
      const remaps = (args.remapProjects ?? []).map(parseProjectRemap);
      log(renderImportSummary(importRuns(args.ticket, remaps)));
      return 0;
    } catch (error) {
      log(`import-runs: ${errorMessage(error)}`);
      return 1;
    }
  },
};
