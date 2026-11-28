// `lancenuit runs --json`: the runs of the runs database in the versioned shape
// of `contracts/runs.ts`, for an application that finds the runs it launched by
// their origin (`LANCENUIT_ORIGIN`) and must not read the database itself.
//
// The run record decides everything a run says (status, holder, pauses, work
// item); this command only projects it.

import type { ListedRun, RunList } from "../../contracts/runs.js";
import { RUN_LIST_SCHEMA_VERSION } from "../../contracts/runs.js";
import { listRecordedRuns, type RecordedRun } from "../../run/index.js";
import { log } from "../../shared/runtime/logging.js";
import type { RunnerArgs } from "../cli-options.js";
import type { RunnerCommand } from "./runner-command.js";
import { errorMessage, writeStdout } from "./shared.js";

type RunsListArgs = Pick<RunnerArgs, "origin" | "runId" | "json">;

export interface RunsListFilter {
  readonly origin?: string;
  readonly runId?: string;
}

function text(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

function listedRunOf(run: RecordedRun): ListedRun {
  const { state } = run;
  const createdAt = text(state.createdAt);
  const updatedAt = text(state.updatedAt);
  return {
    runId: run.runId,
    projectRoot: run.projectRoot,
    ...(run.ticket !== undefined ? { ticket: run.ticket } : {}),
    pipeline: run.pipeline,
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.origin ? { origin: run.origin } : {}),
    effectiveStatus: run.status,
    interrupted: run.interrupted,
    held: run.held,
    ...(run.logDir ? { logDir: run.logDir } : {}),
    ...(run.workItemDir ? { ticketDir: run.workItemDir } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    pauses: run.pauses,
    snapshot: state,
  };
}

/** The runs matching `filter`, most recently updated first. */
export function listRuns(filter: RunsListFilter, now: () => Date = () => new Date()): RunList {
  return {
    schemaVersion: RUN_LIST_SCHEMA_VERSION,
    generatedAt: now().toISOString(),
    runs: listRecordedRuns(filter).map(listedRunOf),
  };
}

export const runsListCommand: RunnerCommand = {
  id: "runs",
  flag: "--runs",
  key: "runsList",
  label: "lancenuit runs",
  desc: "Print the runs of the runs database as versioned JSON (--json, --origin, --run).",
  async run(args: RunsListArgs): Promise<number> {
    if (!args.json) {
      log("runs: only the JSON output exists, pass --json.");
      return 1;
    }
    try {
      const list = listRuns({
        ...(args.origin !== undefined ? { origin: args.origin } : {}),
        ...(args.runId !== undefined ? { runId: args.runId } : {}),
      });
      await writeStdout(`${JSON.stringify(list)}\n`);
      return 0;
    } catch (error) {
      log(`runs: ${errorMessage(error)}`);
      return 1;
    }
  },
};
