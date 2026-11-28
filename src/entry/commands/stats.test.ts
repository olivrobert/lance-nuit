import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRunnerArgs } from "../cli/parse.js";
import { composeRunnerRegistries } from "../composition/registries.js";
import { setLogInterceptor } from "../../shared/runtime/logging.js";
import type { RunSpend } from "../../run/index.js";
import { aggregateHistory, type HistoryEntry, type HistoryRun } from "../../run/stats/history-aggregate.js";
import { seedRuns } from "../../run/stats/test-harness.js";
import { COMMANDS } from "./command.js";
import { renderStats, statsCommand } from "./stats.js";
import { WRAPPER_COMMANDS } from "./wrapper-help.js";

type Fixture = Partial<HistoryEntry> & { runId: string; costUsd?: number; costUnknown?: boolean };

function run({ costUsd, costUnknown, ...overrides }: Fixture): HistoryRun {
  const spend: RunSpend = {
    ...(costUsd !== undefined ? { usd: costUsd } : {}),
    estimated: false,
    lowerBound: costUnknown === true,
  };
  return {
    entry: {
      pipeline: "feature",
      ticket: "PROJ-1",
      parentRunId: null,
      status: "PASS",
      startedAt: "2026-01-10T10:00:00.000Z",
      endedAt: "2026-01-10T10:05:00.000Z",
      durationMs: 300_000,
      failPhase: null,
      totals: { in: 1200, out: 340, cacheRead: 0, cacheWrite: 0 },
      profiles: {},
      branch: null,
      commit: null,
      ...overrides,
    },
    spend,
    location: { cwd: "/project", specPath: ".lance-nuit/work-items" },
  };
}

const runs = (fixtures: readonly Fixture[]): HistoryRun[] => fixtures.map(run);

function render(fixtures: readonly Fixture[]): string {
  const read = runs(fixtures);
  return renderStats(read, aggregateHistory(read));
}

test("stats: an empty history explains where older runs come from instead of printing zeros", () => {
  expect(render([])).toContain("lancenuit migrate-runs");
});

test("stats: the summary reports status, cost, tokens, and the failing phase", () => {
  const output = render([
    { runId: "a", costUsd: 3 },
    { runId: "b", status: "FAIL", failPhase: "implement", costUsd: 1 },
  ]);

  expect(output).toContain("2 run(s)");
  expect(output).toContain("$4.00");
  expect(output).toContain("avg $2.00");
  expect(output).toContain("Failures per phase");
  expect(output).toContain("implement  1");
});

test("stats: an unpriced run is excluded from the total and named as such", () => {
  const output = render([{ runId: "a", costUsd: 2 }, { runId: "b" }]);

  expect(output).toContain("$2.00");
  expect(output).toContain("1 unpriced, excluded");
});

test("stats: a run with an unpriced attempt turns the total into a lower bound", () => {
  const output = render([
    { runId: "a", costUsd: 2 },
    { runId: "b", costUsd: 1, costUnknown: true },
  ]);

  expect(output).toContain("≥ $3.00");
  expect(output).toContain("1 under-counted (unpriced attempts)");
  // The run list carries the same warning per line.
  expect(output).toContain("≥$1.00  b");
});

test("stats: a history with no cost anywhere says so rather than showing $0.00", () => {
  const output = render([{ runId: "a" }]);

  expect(output).toContain("cost unavailable");
  expect(output).not.toContain("$0.00");
});

test("stats: several pipelines get a breakdown, a single one does not repeat itself", () => {
  const many = render([
    { runId: "a", pipeline: "feature" },
    { runId: "b", pipeline: "bugfix" },
  ]);
  expect(many).toContain("Per pipeline");

  const one = render([{ runId: "a" }]);
  expect(one).not.toContain("Per pipeline");
  expect(one).toContain("avg duration 5m00s");
});

test("stats: excluded nested runs are explained, not silently dropped", () => {
  const read = runs([{ runId: "parent" }]);

  expect(renderStats(read, aggregateHistory(read, 2))).toContain("2 nested run(s) excluded");
});

test("stats: the run list is bounded and says how much it withheld", () => {
  const read = runs(Array.from({ length: 4 }, (_unused, index) => ({ runId: `run-${index}` })));

  const output = renderStats(read, aggregateHistory(read), { runRows: 2 });

  expect(output).toContain("run-0");
  expect(output).toContain("... 2 more (use --limit)");
  expect(output).not.toContain("run-3");
});

test("stats: an invalid --since is refused before any history is read", () => {
  // `log` writes to stderr through this interceptor, not through console.
  const messages: string[] = [];
  setLogInterceptor(() => void 0);
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => {
    messages.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    expect(
      statsCommand.run(parseRunnerArgs(["--stats", "--since", "yesterday"]), {
        composeRegistries: composeRunnerRegistries,
      }),
    ).toBe(1);
  } finally {
    process.stderr.write = original;
    setLogInterceptor(undefined);
  }
  expect(messages.join("")).toContain("Invalid duration");
});

test("stats: the command summarizes the current project's runs from the runs database", () => {
  const project = mkdtempSync(join(tmpdir(), "stats-command-"));
  seedRuns([
    {
      runId: "cli-kept",
      project,
      pipeline: "release",
      state: { status: "PASS", createdAt: "2026-01-10T10:00:00.000Z" },
    },
    { runId: "cli-imported", project, pipeline: "release", historyOnly: true, state: { status: "FAIL" }, costUsd: 2 },
    { runId: "cli-other-project", project: mkdtempSync(join(tmpdir(), "stats-command-other-")), pipeline: "release" },
  ]);
  const messages: string[] = [];
  const cwd = process.cwd();
  setLogInterceptor(() => void 0);
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => {
    messages.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    process.chdir(project);
    expect(statsCommand.run(parseRunnerArgs(["--stats"]), { composeRegistries: composeRunnerRegistries })).toBe(0);
  } finally {
    process.chdir(cwd);
    process.stderr.write = original;
    setLogInterceptor(undefined);
  }
  const output = messages.join("");
  expect(output).toContain("2 run(s)");
  expect(output).toContain("cli-kept");
  expect(output).toContain("cli-imported");
  expect(output).not.toContain("cli-other-project");
});

test("stats: --limit bounds a stats listing as well as a scan", () => {
  expect(parseRunnerArgs(["--stats", "--limit", "5"]).limit).toBe(5);
  expect(() => parseRunnerArgs(["--limit", "5"])).toThrow("--scan or --stats");
});

test("stats: the filter options require --stats", () => {
  expect(() => parseRunnerArgs(["--since", "30d"])).toThrow("require --stats");
  expect(() => parseRunnerArgs(["--failures"])).toThrow("require --stats");
  expect(() => parseRunnerArgs(["--include-children"])).toThrow("require --stats");
  expect(parseRunnerArgs(["--stats", "--since", "30d", "--failures"]).since).toBe("30d");
});

test("stats: the command is registered and reachable through the wrapper verb", () => {
  expect(COMMANDS.map((command) => command.id)).toContain("stats");
  expect(WRAPPER_COMMANDS.find((command) => command.verb === "stats")?.flag).toBe("--stats");
});
