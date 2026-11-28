// Commands outside a run: they take neither the lock nor the git guard.

import { buildPipelineContext } from "../../definition/index.js";
import type { RunnerArgs } from "../cli-options.js";
import { log } from "../../shared/runtime/logging.js";
import { inspectTicket, logsForTicket } from "./diagnostics-readers.js";
import { cleanLogs } from "./log-cleaner.js";
import { runDbClean } from "./runs-db.js";
import type { RunnerCommand } from "./runner-command.js";
import { isValidTicket } from "./shared.js";

/** Options each diagnostic command reads, out of the 35 `RunnerArgs` carries. */
type InspectArgs = Pick<RunnerArgs, "ticket" | "runId" | "pipelinePath">;
type LogsArgs = Pick<RunnerArgs, "ticket" | "runId" | "step">;
type CleanArgs = Pick<
  RunnerArgs,
  "ticket" | "logsOnly" | "olderThan" | "keepFailed" | "db" | "projects" | "missingProjects" | "withLogs" | "dryRun"
>;

/** No provider registry: diagnostics read run files only, and must still work
 *  when the run they explain failed on a manifest that cannot load. */
function contextFor(ticket?: string) {
  return buildPipelineContext({ cwd: process.cwd(), ticket });
}

export const inspectCommand: RunnerCommand = {
  id: "inspect",
  flag: "--inspect",
  key: "inspect",
  desc: "Display a ticket's run state and steps.",
  async run(args: InspectArgs): Promise<number> {
    if (!isValidTicket(args.ticket)) {
      log("--inspect requires a valid ticket.");
      return 1;
    }
    const context = contextFor(args.ticket);
    const selection = { runId: args.runId, pipeline: args.pipelinePath };
    const report = await inspectTicket(context, args.ticket, selection);
    process.stdout.write(`${report}\n`);
    return 0;
  },
};

export const logsCommand: RunnerCommand = {
  id: "logs",
  flag: "--logs",
  key: "logs",
  desc: "Display a ticket's attempt logs.",
  run(args: LogsArgs): number {
    if (!isValidTicket(args.ticket)) {
      log("--logs requires a valid ticket.");
      return 1;
    }
    const context = contextFor(args.ticket);
    process.stdout.write(`${logsForTicket(context, args.ticket, args.step, args.runId)}\n`);
    return 0;
  },
};

export const cleanCommand: RunnerCommand = {
  id: "clean",
  flag: "--clean",
  key: "clean",
  desc: "Remove the step logs of old runs (--logs-only), or purge old finished runs from the runs database (--db).",
  run(args: CleanArgs): number {
    if (args.db) return runDbClean(args);
    if (!args.logsOnly) {
      log("--clean requires --logs-only (step logs) or --db (runs database).");
      return 1;
    }
    if (args.ticket && !isValidTicket(args.ticket)) {
      log("--clean: invalid ticket.");
      return 1;
    }
    const context = contextFor(args.ticket);
    const result = cleanLogs(context, args.ticket, args.olderThan, args.keepFailed);
    log(`Cleaned ${result.files} log file(s) in ${result.runs} run(s). Run records unchanged.`);
    return 0;
  },
};
