import { expect, test } from "bun:test";
import type { PersistedRun } from "../persisted.js";
import { runMetrics } from "./run-metrics.js";

function run(extra: Partial<PersistedRun> = {}): PersistedRun {
  return {
    schemaVersion: 2,
    runId: "r",
    name: "p",
    pipeline: "p",
    createdAt: "2026-11-28T10:00:00.000Z",
    updatedAt: "2026-11-28T10:30:00.000Z",
    steps: [
      {
        id: "a",
        status: "done",
        retries: 0,
        started_at: "2026-11-28T09:59:00.000Z",
        finished_at: "2026-11-28T10:10:00.000Z",
        control: { duration_ms: 5, total_cost_usd: 1.25, cost_estimated: true },
        usage: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 30, cache_creation_tokens: 40 },
      },
      { id: "b", status: "pending", retries: 0 },
    ],
    ...extra,
  };
}

test("runMetrics: spend and tokens as every reader prints them", () => {
  expect(runMetrics(run({ status: "PASS" }))).toEqual({
    costUsd: 1.25,
    costEstimated: true,
    costUnknown: false,
    durationMs: 31 * 60_000,
    tokensInput: 10,
    tokensOutput: 20,
    tokensCacheRead: 30,
    tokensCacheWrite: 40,
  });
});

test("runMetrics: a run in flight ends at its last step finish, a run with nothing measured has no figures", () => {
  expect(runMetrics(run({ status: "RUNNING" })).durationMs).toBe(11 * 60_000);
  expect(runMetrics({ schemaVersion: 2, name: "p", pipeline: "p", steps: [] })).toEqual({
    costUsd: null,
    costEstimated: false,
    costUnknown: false,
    durationMs: null,
    tokensInput: null,
    tokensOutput: null,
    tokensCacheRead: null,
    tokensCacheWrite: null,
  });
});

test("runMetrics: an unpriced attempt makes the cost a lower bound", () => {
  const unpriced = run({ status: "FAIL" });
  unpriced.steps[0]!.control = { duration_ms: 5, cost_unknown: true };
  expect(runMetrics(unpriced)).toMatchObject({ costUsd: null, costUnknown: true });
});
