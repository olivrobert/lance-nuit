// `lancenuit stats` and the dashboard's statistics page list the same runs at the
// same amounts: both read the `runs` table through `readHistoryRuns`, whether a
// run keeps its full snapshot or only the summary imported from the former
// `runs.jsonl`. Each case below is one way a run's figures can be recorded.

import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readStats } from "../../src/dashboard/read-model/stats.js";
import {
  cleanupTempDirs,
  makeProject,
  makeTempDir,
  SPEC_PATH,
  workItemDir,
  writeProjectsFile,
} from "../../src/dashboard/read-model/test-harness.js";
import type { RunSpend } from "../../src/run/index.js";
import { summarizeHistory } from "../../src/run/stats/history-reader.js";
import { type SeedRun, seedRuns } from "../../src/run/stats/test-harness.js";

afterEach(() => cleanupTempDirs());

const TICKET = "DEMO-1";

/** A cost as both screens can state it; `null` when neither prints a figure. */
type Printed = { usd?: number; estimated: boolean; floor: boolean } | null;

function printedSpend(spend: RunSpend): Printed {
  if (spend.usd === undefined && !spend.lowerBound) return null;
  return {
    ...(spend.usd !== undefined ? { usd: spend.usd } : {}),
    estimated: spend.estimated,
    floor: spend.lowerBound,
  };
}

test("stats: the CLI and the dashboard agree on every run, whatever its row keeps", () => {
  const home = makeTempDir("history-agree-home-");
  const project = makeProject("demo-app");
  writeProjectsFile(home, [project]);
  const env = { ...process.env, PIPELINE_HOME: home };
  const run = (runId: string, pipeline: string, row: Partial<SeedRun>): SeedRun => ({
    runId,
    project,
    pipeline,
    logDir: join(workItemDir(project, TICKET), "runs", pipeline, runId),
    ...row,
    state: { ticket: TICKET, status: "PASS", ...row.state },
  });

  seedRuns([
    run("live", "feature", { costUsd: 5 }),
    run("failed", "review", { costUsd: 2, state: { status: "FAIL" } }),
    // Some spend could not be priced: a floor on both screens.
    run("floor", "bugfix", { costUsd: 1, costUnknown: true }),
    // Imported from `runs.jsonl`, its figure computed from a rate table.
    run("imported", "lot", { historyOnly: true, costUsd: 4, costEstimated: true }),
    // Nothing priced it: unpriced on both screens, never $0.00.
    run("unpriced", "triage", { historyOnly: true }),
    // Already inside its parent's total.
    run("child", "lot", { costUsd: 0.5, state: { parentRunId: "live" } }),
  ]);

  const cli = new Map(
    summarizeHistory({ cwd: project, specPath: SPEC_PATH }, {}).runs.map((found) => [
      found.entry.runId,
      printedSpend(found.spend),
    ]),
  );
  const dashboard = new Map(
    readStats({ env }).tickets.flatMap((ticket) =>
      ticket.runs.map((found): [string, Printed] => [
        found.runId,
        found.cost
          ? {
              ...(found.cost.usd !== undefined ? { usd: found.cost.usd } : {}),
              estimated: found.cost.estimated,
              floor: found.cost.unknown === true,
            }
          : null,
      ]),
    ),
  );

  expect([...dashboard.keys()].sort()).toEqual([...cli.keys()].sort());
  expect(Object.fromEntries(dashboard)).toEqual(Object.fromEntries(cli));
  expect(Object.fromEntries(cli)).toEqual({
    live: { usd: 5, estimated: false, floor: false },
    failed: { usd: 2, estimated: false, floor: false },
    floor: { usd: 1, estimated: false, floor: true },
    imported: { usd: 4, estimated: true, floor: false },
    unpriced: null,
  });
});
