import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { readRunJson, readRunRowOf, readRunState, seedRun } from "../../../tests/runs-db.js";
import type { AgentCapabilities, AgentRequest } from "../../contracts/backends.js";
import { createDefaultAgentBackendRegistry } from "../../agents/default-registry.js";
import type { PipelineContext } from "../../shared/language/context.js";
import { buildPipelineContext } from "../../definition/pipeline/context.js";
import { runSpend } from "../../run/record/cost-accounting.js";
import { appendRunEvent, readRunEvents } from "../../run/record/run-journal.js";
import { abortRun, finalizeRun } from "../../run/record/run-transitions.js";
import { loadOrCreateRun } from "./load-or-create-run.js";
import { saveRun } from "../../run/record/run-repository.js";
import { updateStep } from "../../run/record/run-transitions.js";
import type { PersistedRun } from "../../run/persisted.js";
import { withRunsDb } from "../../run/db/index.js";
import { pipelineRunsDir } from "../../run/record/stores/run-storage.js";
import { createAbortScope } from "../abort.js";
import { NULL_RUN_OUTPUT } from "../run-output.js";
import { childContext } from "./pipeline-orchestration-resolution.js";
import { executeRunSteps, stepLoopDeps } from "./step-loop.js";
import { writable } from "../../run/record/run.js";

const REGISTRY = createDefaultAgentBackendRegistry();
const COST_BACKEND = `pipeline-compose-cost-${process.pid}`;
const costCalls: Array<{ ok: boolean; cost: number }> = [];
const costCapabilities: AgentCapabilities = {
  structuredOutput: true,
  streaming: false,
  resume: false,
  usageTokens: false,
  cost: "exact",
};

if (!REGISTRY.has(COST_BACKEND)) {
  REGISTRY.register({
    id: COST_BACKEND,
    capabilities: costCapabilities,
    create(options) {
      const defaultCost =
        typeof options === "object" && options && "cost" in options && typeof options.cost === "number"
          ? options.cost
          : 0;
      return {
        id: COST_BACKEND,
        capabilities: costCapabilities,
        async run(request: AgentRequest) {
          const planned = costCalls.shift() ?? { ok: true, cost: defaultCost };
          const charged =
            request.budgetRemaining != null ? Math.min(planned.cost, request.budgetRemaining) : planned.cost;
          const overBudget = charged < planned.cost;
          // A prompt `write:<path>` stands for an agent that produces that file.
          if (planned.ok && !overBudget && request.prompt.startsWith("write:")) {
            const path = request.prompt.slice("write:".length);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, "done\n");
          }
          return {
            provider: COST_BACKEND,
            output: "",
            ok: planned.ok && !overBudget,
            stats: { duration_ms: 1, total_cost_usd: charged },
            ...(planned.ok && !overBudget ? {} : { failReason: overBudget ? "budget exceeded" : "planned failure" }),
          };
        },
      };
    },
  });
}

/** A backend that spends tokens and reports no price: the shape `splitAttemptStats`
 *  normalizes into `cost_unknown`. No pricing table can cover it, so a capped run
 *  that used it can only continue under an explicit authorization. */
const UNPRICED_BACKEND = `pipeline-compose-unpriced-${process.pid}`;
/** Every turn the unpriced backend actually ran. A fan-out that kept spawning
 *  children after the ceiling became unenforceable shows up here as extra
 *  entries, which no snapshot field would have made visible. */
const unpricedSpawns: string[] = [];
const unpricedCapabilities: AgentCapabilities = {
  structuredOutput: true,
  streaming: false,
  resume: false,
  usageTokens: true,
  cost: "none",
};

/** Answers once `overlapping.expected` agents are in flight at the same time: agents
 *  running one after the other would never get there, and the test would time out. */
const OVERLAP_BACKEND = `pipeline-compose-overlap-${process.pid}`;
const overlapping = { expected: 0, arrived: 0, open: () => {} };
let allArrived = Promise.resolve();

if (!REGISTRY.has(OVERLAP_BACKEND)) {
  REGISTRY.register({
    id: OVERLAP_BACKEND,
    capabilities: unpricedCapabilities,
    create() {
      return {
        id: OVERLAP_BACKEND,
        capabilities: unpricedCapabilities,
        async run() {
          overlapping.arrived += 1;
          if (overlapping.arrived % overlapping.expected === 0) overlapping.open();
          await allArrived;
          return { provider: OVERLAP_BACKEND, output: "", ok: true, stats: { duration_ms: 1 } };
        },
      };
    },
  });
}

if (!REGISTRY.has(UNPRICED_BACKEND)) {
  REGISTRY.register({
    id: UNPRICED_BACKEND,
    capabilities: unpricedCapabilities,
    create() {
      return {
        id: UNPRICED_BACKEND,
        capabilities: unpricedCapabilities,
        async run(request: AgentRequest) {
          unpricedSpawns.push(request.prompt);
          return {
            provider: UNPRICED_BACKEND,
            output: "",
            ok: true,
            stats: { duration_ms: 1, input_tokens: 1000, output_tokens: 100 },
          };
        },
      };
    },
  });
}

/** The parent's own run directory. Its basename is its run id, which the runs
 *  database shares across the suite: one per test. */
function parentRunDirOf(root: string): string {
  return join(root, `parent-run-${basename(root)}`);
}

function writePipeline(root: string, name: string, source: string): string {
  const path = join(root, `${name}.ts`);
  writeFileSync(path, source);
  return path;
}

function actionPipelineSource(name: string, label: string): string {
  return `
import { appendFileSync } from "node:fs";
import { join } from "node:path";

export default ({ pipeline, actionStep }) => pipeline(${JSON.stringify(name)})
  .add(actionStep({ id: ${JSON.stringify(label)}, name: ${JSON.stringify(label)},
    run: ctx => { appendFileSync(join(ctx.cwd, "trace.log"), ${JSON.stringify(`${label}:`)} + (ctx.ticket ?? "-") + "\\n"); },
    describe: ${JSON.stringify(label)}, rerunOnResume: true }))
  .build();
`;
}

async function executeParent(
  parentPath: string,
  root: string,
  ticket: string,
  runDir: string,
  fresh: boolean,
  contextOverride?: PipelineContext,
) {
  const context = contextOverride ?? buildPipelineContext({ cwd: root, ticket, agentBackendRegistry: REGISTRY });
  const { run } = await loadOrCreateRun({ pipelinePath: parentPath, ticket, runDir, fresh, context, worktree: false });
  const outcome = await executeRunSteps(run, { resuming: !fresh }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(run, outcome);
  return { run, outcome };
}

test("pipeline-orchestration: reports a child verdict as a verdict on the parent", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-child-verdict-"));
  const childPath = writePipeline(root, "child", actionPipelineSource("child", "child"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .add(forEachPipeline({
    id: "children", name: "Children", items: ["P-01"], pipeline: "./${childPath.slice(root.length + 1)}",
  })).build();
`,
  );
  const parentRunDir = parentRunDirOf(root);
  const parent = writable(
    (
      await loadOrCreateRun({
        pipelinePath: parentPath,
        ticket: "P",
        runDir: parentRunDir,
        fresh: true,
        context: buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY }),
        worktree: false,
      })
    ).run,
  );
  const parentStep = parent.steps[0]!;
  const childRunId = `verdict-child-${basename(root)}`;
  const childCtx = buildPipelineContext({ cwd: root, ticket: "P-01", agentBackendRegistry: REGISTRY });
  const childRunDir = join(pipelineRunsDir("child", "P-01", childCtx), childRunId);
  seedRun(
    {
      schemaVersion: 2,
      runId: childRunId,
      name: "child",
      ticket: "P-01",
      pipeline: "child",
      pipeline_path: childPath,
      status: "FAIL",
      outcome: {
        phase: "child",
        reason: "AC-4 is not satisfied",
        logPath: null,
        resumable: true,
        failKind: "verdict",
      },
      parentRunId: parent.runId,
      parentNodeId: parentStep.id,
      rootRunId: parent.rootRunId,
      budgetScopeId: parent.budgetScopeId,
      // Terminal child: nothing left to rerun, so the parent only relays its
      // outcome.
      steps: [{ id: "child", status: "skipped", retries: 0 }],
    } as unknown as PersistedRun,
    { cwd: root, logDir: childRunDir },
  );
  // The technical cause of a PREVIOUS attempt, which must not survive the one
  // that now stops on a verdict.
  parentStep.status = "failed";
  parentStep.errors = "process killed: timeout (900s)";
  parentStep.fail_kind = "technical";
  parentStep.orchestration = {
    kind: "forEachPipeline",
    items: ["P-01"],
    children: [
      {
        key: "main:0",
        kind: "main",
        pipeline: `./${childPath.slice(root.length + 1)}`,
        ticket: "P-01",
        runId: childRunId,
        status: "running",
        accountedCostUsd: 0,
      },
    ],
  };
  saveRun(parent);

  const resumed = await executeParent(parentPath, root, "P", parentRunDir, false);

  expect(resumed.run.status).toBe("FAIL");
  expect(resumed.run.steps[0]!.fail_kind).toBe("verdict");
  expect(resumed.run.outcome?.failKind).toBe("verdict");
  expect(resumed.run.outcome?.reason).toBe("AC-4 is not satisfied");
});

test("pipeline-orchestration: reports a child blocked by its environment as blocked on the parent", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-child-blocked-"));
  const childPath = writePipeline(root, "child", actionPipelineSource("child", "child"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .add(forEachPipeline({
    id: "children", name: "Children", items: ["P-01"], pipeline: "./${childPath.slice(root.length + 1)}",
  })).build();
`,
  );
  const parentRunDir = parentRunDirOf(root);
  const parent = writable(
    (
      await loadOrCreateRun({
        pipelinePath: parentPath,
        ticket: "P",
        runDir: parentRunDir,
        fresh: true,
        context: buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY }),
        worktree: false,
      })
    ).run,
  );
  const parentStep = parent.steps[0]!;
  const childRunId = `blocked-child-${basename(root)}`;
  const childCtx = buildPipelineContext({ cwd: root, ticket: "P-01", agentBackendRegistry: REGISTRY });
  const childRunDir = join(pipelineRunsDir("child", "P-01", childCtx), childRunId);
  seedRun(
    {
      schemaVersion: 2,
      runId: childRunId,
      name: "child",
      ticket: "P-01",
      pipeline: "child",
      pipeline_path: childPath,
      // A terminal child, reported as-is: the shape `finalizeRun` leaves behind
      // when a step stops the run as blocked. `report.test.ts` pins that
      // finalization; this test pins that the parent reads the cause back out of
      // it, which is the whole point of persisting it on a STOPPED outcome.
      status: "STOPPED",
      stopped_reason: "the release branch is missing",
      outcome: {
        phase: "child",
        reason: "the release branch is missing",
        logPath: null,
        resumable: true,
        failKind: "verdict",
        failCause: "blocked",
        stop: { kind: "blocked", detail: "the release branch is missing" },
      },
      parentRunId: parent.runId,
      parentNodeId: parentStep.id,
      rootRunId: parent.rootRunId,
      budgetScopeId: parent.budgetScopeId,
      steps: [{ id: "child", status: "skipped", retries: 0 }],
    } as unknown as PersistedRun,
    { cwd: root, logDir: childRunDir },
  );
  parentStep.status = "running";
  parentStep.orchestration = {
    kind: "forEachPipeline",
    items: ["P-01"],
    children: [
      {
        key: "main:0",
        kind: "main",
        pipeline: `./${childPath.slice(root.length + 1)}`,
        ticket: "P-01",
        runId: childRunId,
        status: "running",
        accountedCostUsd: 0,
      },
    ],
  };
  saveRun(parent);

  const resumed = await executeParent(parentPath, root, "P", parentRunDir, false);

  // The parent is only the carrier of the child's answer: a subtree stopped by an
  // obstacle outside the code must not send the parent into a repair pass that
  // would hit the same obstacle.
  expect(resumed.run.status).toBe("STOPPED");
  expect(resumed.run.steps[0]!.fail_cause).toBe("blocked");
  expect(resumed.run.outcome?.failCause).toBe("blocked");
  expect(resumed.run.outcome?.reason).toBe("the release branch is missing");
});

test("forEachPipeline: validates the contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-"));
  const childPath = writePipeline(root, "child", actionPipelineSource("child", "child"));
  const afterPath = writePipeline(root, "after", actionPipelineSource("after", "after"));
  const finalizePath = writePipeline(root, "finalize", actionPipelineSource("finalize", "finalize"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
export default ({ pipeline, forEachPipeline, actionStep, textArtifact }) => pipeline("parent")
  .maxCost(10)
  .add(
    forEachPipeline({
      id: "children",
      name: "Children",
      items: ["P-01", "P-02"],
      pipeline: "./${childPath.slice(root.length + 1)}",
      afterEach: {
        pipeline: "./${afterPath.slice(root.length + 1)}",
        when: ctx => ctx.ticket === "P-01",
        ticket: ctx => ctx.ticket,
      },
      afterAll: {
        pipeline: "./${finalizePath.slice(root.length + 1)}",
        ticket: ctx => ctx.ticket,
      },
    }),
    actionStep({ id: "parent-after", name: "parent-after", output: [textArtifact("parent-after.txt")], run: async ctx => { appendFileSync(join(ctx.cwd, "trace.log"), "parent-after:" + (ctx.ticket ?? "-") + "\\n"); await textArtifact("parent-after.txt").write(ctx, "done\\n"); }, describe: "parent-after" }),
  )
  .build();
`,
  );
  const runDir = parentRunDirOf(root);

  const first = await executeParent(parentPath, root, "P", runDir, true);
  expect(first.outcome.failed).toBe(false);
  expect(first.run.status).toBe("PASS");
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual([
    "child:P-01",
    "after:P-01",
    "child:P-02",
    "finalize:P",
    "parent-after:P",
  ]);

  const orchestration = first.run.steps[0]!.orchestration!;
  expect(orchestration.children.map((child) => [child.key, child.status, child.ticket])).toEqual([
    ["main:0", "done", "P-01"],
    ["afterEach:0", "done", "P-01"],
    ["main:1", "done", "P-02"],
    ["afterEach:1", "skipped", "P-02"],
    ["afterAll", "done", "P"],
  ]);
  expect(orchestration.children.filter((child) => child.status === "done").every((child) => child.runId)).toBe(true);

  const childRef = orchestration.children.find((child) => child.key === "main:0")!;
  const childStatePath = join(
    pipelineRunsDir(
      "child",
      "P-01",
      buildPipelineContext({ cwd: root, ticket: "P-01", agentBackendRegistry: REGISTRY }),
    ),
    childRef.runId!,
  );
  expect(readRunRowOf(childRef.runId!)?.logDir).toBe(childStatePath);
  const childState = readRunJson(childStatePath);
  expect(childState.parentRunId).toBe(first.run.runId);
  expect(childState.parentNodeId).toBe("children");
  expect(childState.rootRunId).toBe(first.run.rootRunId);
  expect(childState.budgetScopeId).toBe(first.run.budgetScopeId);

  const beforeResume = readFileSync(join(root, "trace.log"), "utf8");
  const { run: reopened } = await loadOrCreateRun({
    pipelinePath: parentPath,
    ticket: "P",
    runDir,
    fresh: false,
    context: buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY }),
    worktree: false,
  });
  expect(reopened.readOnly).toBe(true);
  expect(reopened.status).toBe("PASS");
  expect(readFileSync(join(root, "trace.log"), "utf8")).toBe(beforeResume);
  expect(reopened.steps[0]!.orchestration!.children).toEqual(orchestration.children);
});

test("pipeline-orchestration: preserves a terminal child verdict on resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-terminal-child-"));
  const childPath = writePipeline(root, "child", actionPipelineSource("child", "child"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .add(forEachPipeline({
    id: "children", name: "Children", items: ["P-01"], pipeline: "./${childPath.slice(root.length + 1)}",
  })).build();
`,
  );
  const parentRunDir = parentRunDirOf(root);
  const parent = writable(
    (
      await loadOrCreateRun({
        pipelinePath: parentPath,
        ticket: "P",
        runDir: parentRunDir,
        fresh: true,
        context: buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY }),
        worktree: false,
      })
    ).run,
  );
  const parentStep = parent.steps[0]!;
  const childRunId = `stopped-child-${basename(root)}`;
  const childContext = buildPipelineContext({ cwd: root, ticket: "P-01", agentBackendRegistry: REGISTRY });
  const childRunDir = join(pipelineRunsDir("child", "P-01", childContext), childRunId);
  seedRun(
    {
      schemaVersion: 2,
      runId: childRunId,
      name: "child",
      ticket: "P-01",
      pipeline: "child",
      pipeline_path: childPath,
      status: "STOPPED",
      stopped_reason: "manual stop",
      outcome: { phase: "child", reason: "manual stop", logPath: null, resumable: true },
      parentRunId: parent.runId,
      parentNodeId: parentStep.id,
      rootRunId: parent.rootRunId,
      budgetScopeId: parent.budgetScopeId,
      steps: [{ id: "child", status: "skipped", retries: 0 }],
    } as unknown as PersistedRun,
    { cwd: root, logDir: childRunDir },
  );
  parentStep.status = "failed";
  parentStep.errors = "resume child";
  parentStep.orchestration = {
    kind: "forEachPipeline",
    items: ["P-01"],
    children: [
      {
        key: "main:0",
        kind: "main",
        pipeline: `./${childPath.slice(root.length + 1)}`,
        ticket: "P-01",
        runId: childRunId,
        status: "running",
        accountedCostUsd: 0,
      },
    ],
  };
  saveRun(parent);

  const resumed = await executeParent(parentPath, root, "P", parentRunDir, false);
  const childState = readRunJson(childRunDir);

  expect(resumed.run.status).toBe("STOPPED");
  expect(resumed.run.steps[0]!.orchestration!.children[0]!.status).toBe("failed");
  expect(childState.status).toBe("STOPPED");
  expect(childState.stopped_reason).toBe("manual stop");
});

test("forEachPipeline: validates the contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-lot-"));
  const childPath = writePipeline(
    root,
    "child",
    `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
export default ({ pipeline, actionStep }) => pipeline("child")
  .add(actionStep({ id: "work", name: "work", run: ctx => { appendFileSync(join(ctx.cwd, "trace.log"), (ctx.ticket ?? "-") + ":" + (ctx.lot?.id ?? "-") + "\\n"); }, describe: "work", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .add(forEachPipeline({
    id: "lots", name: "Lots", items: ["LOT-01", "LOT-02"],
    ticket: ctx => ctx.ticket,
    lot: (_ctx, item) => ({ id: item, title: item, risk: 1, steps: [1], dependsOn: [], acceptanceCriteria: ["AC-1"] }),
    pipeline: "./${childPath.slice(root.length + 1)}",
  })).build();
`,
  );

  const { run, outcome } = await executeParent(parentPath, root, "PROJ-1", parentRunDirOf(root), true);
  expect(outcome.failed).toBe(false);
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual(["PROJ-1:LOT-01", "PROJ-1:LOT-02"]);
  const children = run.steps[0]!.orchestration!.children.filter((child) => child.kind === "main");
  expect(children.map((child) => child.lot?.id)).toEqual(["LOT-01", "LOT-02"]);
  const state = readRunJson(children[0]!.runId!);
  expect(state.lot).toMatchObject({ id: "LOT-01", title: "LOT-01" });
});

test("forEachPipeline: validates the contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-fail-"));
  const childPath = writePipeline(
    root,
    "child",
    `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
export default ({ pipeline, actionStep }) => pipeline("child")
  .add(actionStep({ id: "work", name: "work", run: ctx => {
    appendFileSync(join(ctx.cwd, "trace.log"), "child:" + ctx.ticket + "\\n");
    if (ctx.ticket === "P-02") throw new Error("child failed");
  }, describe: "work", rerunOnResume: true })).build();
`,
  );
  const afterPath = writePipeline(root, "after", actionPipelineSource("after", "after"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .add(forEachPipeline({
    id: "children", name: "Children", items: ["P-01", "P-02", "P-03"],
    pipeline: "./${childPath.slice(root.length + 1)}",
    afterEach: { pipeline: "./${afterPath.slice(root.length + 1)}" },
    afterAll: { pipeline: "./missing-finalize.ts" },
  })).build();
`,
  );

  const { run, outcome } = await executeParent(parentPath, root, "P", parentRunDirOf(root), true);
  expect(outcome.failed).toBe(true);
  expect(run.status).toBe("FAIL");
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual([
    "child:P-01",
    "after:P-01",
    "child:P-02",
  ]);
  const state = run.steps[0]!.orchestration!;
  expect(state.children.find((child) => child.key === "main:1")?.status).toBe("failed");
  expect(state.children.some((child) => child.key === "main:2")).toBe(false);
  expect(state.children.some((child) => child.key === "afterAll")).toBe(false);
});

test("pipeline-orchestration: validates the integration contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-recursive-"));
  const projectPipelines = join(root, ".lance-nuit", "pipelines");
  mkdirSync(projectPipelines, { recursive: true });
  writeFileSync(join(projectPipelines, "grand.ts"), actionPipelineSource("grand", "grand"));
  writeFileSync(
    join(projectPipelines, "middle.ts"),
    `
export default ({ pipeline, forEachPipeline }) => pipeline("middle")
  .add(forEachPipeline({
    id: "grandchildren",
    name: "Grandchildren",
    items: ctx => [ctx.ticket + "-grand"],
    pipeline: "./grand.ts",
  })).build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
export default ({ pipeline, runPipeline, actionStep }) => pipeline("parent")
  .add(
    runPipeline({
      id: "middle",
      name: "Middle",
      pipeline: "middle",
      ticket: ctx => ctx.ticket + "-middle",
    }),
    actionStep({ id: "parent-after", name: "parent-after", run: ctx => { appendFileSync(join(ctx.cwd, "trace.log"), "parent:" + ctx.ticket + "\\n"); }, describe: "parent-after", rerunOnResume: true }),
  )
  .build();
`,
  );

  const { run, outcome } = await executeParent(parentPath, root, "P", parentRunDirOf(root), true);
  expect(outcome.failed).toBe(false);
  expect(run.status).toBe("PASS");
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual([
    "grand:P-middle-grand",
    "parent:P",
  ]);

  expect(readRunJson(run.run_dir).pipelineLineage).toEqual([{ pipelinePath: parentPath, ticket: "P" }]);
  const parentState = run.steps[0]!.orchestration!;
  const middleRef = parentState.children.find((child) => child.key === "main")!;
  expect(middleRef.status).toBe("done");
  expect(middleRef.runId).toBeTruthy();
  const middleStatePath = join(
    pipelineRunsDir(
      "middle",
      "P-middle",
      buildPipelineContext({ cwd: root, ticket: "P-middle", agentBackendRegistry: REGISTRY }),
    ),
    middleRef.runId!,
  );
  expect(readRunRowOf(middleRef.runId!)?.logDir).toBe(middleStatePath);
  const middleState = readRunJson(middleStatePath);
  expect(middleState.parentRunId).toBe(run.runId);
  expect(middleState.parentNodeId).toBe("middle");
  expect(middleState.rootRunId).toBe(run.rootRunId);
  expect(middleState.pipelineLineage).toEqual([
    { pipelinePath: parentPath, ticket: "P" },
    { pipelinePath: join(projectPipelines, "middle.ts"), ticket: "P-middle" },
  ]);

  const nestedRef = middleState.steps[0].orchestration.children[0];
  expect(nestedRef.pipeline).toBe("./grand.ts");
  const grandStatePath = join(
    pipelineRunsDir(
      "grand",
      "P-middle-grand",
      buildPipelineContext({ cwd: root, ticket: "P-middle-grand", agentBackendRegistry: REGISTRY }),
    ),
    nestedRef.runId,
  );
  expect(readRunRowOf(nestedRef.runId)?.logDir).toBe(grandStatePath);
  const grandState = readRunJson(grandStatePath);
  expect(grandState.parentRunId).toBe(middleRef.runId);
  expect(grandState.parentNodeId).toBe("grandchildren");
  expect(grandState.rootRunId).toBe(run.rootRunId);
  expect(grandState.pipelineLineage).toEqual([
    { pipelinePath: parentPath, ticket: "P" },
    { pipelinePath: join(projectPipelines, "middle.ts"), ticket: "P-middle" },
    { pipelinePath: join(projectPipelines, "grand.ts"), ticket: "P-middle-grand" },
  ]);
});

test("pipeline-orchestration: validates the integration contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-self-cycle-"));
  const pipelinePath = writePipeline(
    root,
    "self",
    `
export default ({ pipeline, runPipeline }) => pipeline("self")
  .add(runPipeline({ id: "again", name: "Again", pipeline: "./self.ts" }))
  .build();
`,
  );

  const { run, outcome } = await executeParent(pipelinePath, root, "P-01", parentRunDirOf(root), true);
  expect(outcome.failed).toBe(true);
  expect(run.steps[0]!.errors).toContain("pipeline/ticket pair already present");
  expect(run.steps[0]!.errors).toContain(`${pipelinePath} [P-01] → ${pipelinePath} [P-01]`);
  expect(run.steps[0]!.orchestration!.children[0]!.runId).toBeUndefined();
});

test("pipeline-orchestration: validates the integration contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-indirect-cycle-"));
  const aPath = writePipeline(
    root,
    "a",
    `
export default ({ pipeline, runPipeline }) => pipeline("a")
  .add(runPipeline({ id: "call-b", name: "Call B", pipeline: "./b.ts" }))
  .build();
`,
  );
  const bPath = writePipeline(
    root,
    "b",
    `
export default ({ pipeline, runPipeline }) => pipeline("b")
  .add(runPipeline({ id: "call-a", name: "Call A", pipeline: "./a.ts" }))
  .build();
`,
  );

  const { run, outcome } = await executeParent(aPath, root, "P-01", parentRunDirOf(root), true);
  expect(outcome.failed).toBe(true);
  expect(run.outcome?.reason).toContain(`${aPath} [P-01] → ${bPath} [P-01] → ${aPath} [P-01]`);
});

test("pipeline-orchestration: validates the integration contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-depth-"));
  const pipelinePath = writePipeline(
    root,
    "recursive",
    `
export default ({ pipeline, runPipeline }) => pipeline("recursive")
  .add(runPipeline({
    id: "next",
    name: "Next",
    pipeline: "./recursive.ts",
    ticket: ctx => String(Number(ctx.ticket) + 1),
    when: ctx => Number(ctx.ticket) < 16,
  }))
  .build();
`,
  );

  const allowed = await executeParent(pipelinePath, root, "1", join(root, "allowed-run"), true);
  expect(allowed.outcome.failed).toBe(false);
  expect(allowed.run.status).toBe("PASS");

  const tooDeepPath = writePipeline(
    root,
    "too-deep",
    `
export default ({ pipeline, runPipeline }) => pipeline("too-deep")
  .add(runPipeline({
    id: "next",
    name: "Next",
    pipeline: "./too-deep.ts",
    ticket: ctx => String(Number(ctx.ticket) + 1),
    when: ctx => Number(ctx.ticket) < 17,
  }))
  .build();
`,
  );
  const rejected = await executeParent(tooDeepPath, root, "1", join(root, "rejected-run"), true);
  expect(rejected.outcome.failed).toBe(true);
  expect(rejected.run.outcome?.reason).toContain("Maximum composition depth (16) exceeded");
  expect(rejected.run.outcome?.reason).toContain(`${tooDeepPath} [1]`);
  expect(rejected.run.outcome?.reason).toContain(`${tooDeepPath} [17]`);
});

test("pipeline-orchestration: validates the integration contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-resume-cost-"));
  costCalls.push({ ok: true, cost: 0.4 });
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, llmStep }) => pipeline("child")
  .maxCost(1)
  .add(llmStep({ id: "work", name: "work", backend: ${JSON.stringify(COST_BACKEND)}, profile: "coder", options: { cost: 0.4 }, command: "work", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .maxCost(1)
  .add(forEachPipeline({
    id: "children", name: "Children", items: ["P-01"], pipeline: "./${childPath.slice(root.length + 1)}",
  })).build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: {
      ...base.config,
      profiles: {
        ...base.config.profiles,
        coder: { backends: { [COST_BACKEND]: {} } },
      },
    },
  });
  const parent = writable(
    (
      await loadOrCreateRun({
        pipelinePath: parentPath,
        ticket: "P",
        runDir: parentRunDirOf(root),
        fresh: true,
        context,
        worktree: false,
      })
    ).run,
  );
  const parentStep = parent.steps[0]!;
  const childContext = buildPipelineContext({
    cwd: root,
    ticket: "P-01",
    config: context.config,
    agentBackendRegistry: REGISTRY,
  });
  const manualChildId = `manual-child-${basename(root)}`;
  const childRunDir = join(pipelineRunsDir("child", "P-01", childContext), manualChildId);
  const { run: childRun } = await loadOrCreateRun({
    pipelinePath: childPath,
    ticket: "P-01",
    runDir: childRunDir,
    fresh: true,
    context: childContext,
    maxCostUsd: 1,
    parentRunId: parent.runId,
    parentNodeId: parentStep.id,
    rootRunId: parent.rootRunId,
    budgetScopeId: parent.budgetScopeId,
    worktree: false,
  });
  const childOutcome = await executeRunSteps(
    childRun,
    { resuming: false },
    stepLoopDeps(NULL_RUN_OUTPUT),
    childContext,
  );
  finalizeRun(childRun, childOutcome);
  expect(childRun.status).toBe("PASS");
  expect(costCalls).toHaveLength(0);

  parentStep.status = "failed";
  parentStep.errors = "interruption avant comptabilisation";
  parentStep.orchestration = {
    kind: "forEachPipeline",
    items: ["P-01"],
    children: [
      {
        key: "main:0",
        kind: "main",
        pipeline: `./${childPath.slice(root.length + 1)}`,
        ticket: "P-01",
        runId: manualChildId,
        status: "running",
        accountedCostUsd: 0,
      },
    ],
  };
  saveRun(parent);

  const firstResume = await executeParent(parentPath, root, "P", parentRunDirOf(root), false, context);
  expect(firstResume.outcome.failed).toBe(false);
  expect(firstResume.run.steps[0]!.control?.total_cost_usd).toBeCloseTo(0.4, 10);
  expect(firstResume.run.steps[0]!.orchestration!.children[0]!.status).toBe("done");
  expect(firstResume.run.steps[0]!.orchestration!.children[0]!.accountedCostUsd).toBeCloseTo(0.4, 10);
  expect(costCalls).toHaveLength(0);

  // Interruption after reconciliation: resuming the node must not recharge
  // the cost already charged to the parent step.
  updateStep(firstResume.run, firstResume.run.steps[0]!, "failed", "interruption after accounting");
  writable(firstResume.run).status = "FAIL";
  saveRun(writable(firstResume.run));
  const secondResume = await executeParent(parentPath, root, "P", parentRunDirOf(root), false, context);
  expect(secondResume.outcome.failed).toBe(false);
  expect(secondResume.run.steps[0]!.control?.total_cost_usd).toBeCloseTo(0.4, 10);
  expect(secondResume.run.steps[0]!.orchestration!.children[0]!.accountedCostUsd).toBeCloseTo(0.4, 10);
  expect(costCalls).toHaveLength(0);
});

test("pipeline-orchestration: validates the integration contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-budget-"));
  costCalls.push({ ok: false, cost: 0.4 }, { ok: true, cost: 0.4 }, { ok: true, cost: 0.4 });
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, llmStep }) => pipeline("child")
  .maxCost(1)
  .add(llmStep({ id: "work", name: "work", backend: ${JSON.stringify(COST_BACKEND)}, profile: "coder", options: { cost: 0.4 }, command: "work", onFail: { retries: 1 }, rerunOnResume: true }))
  .build();
`,
  );
  const afterPath = writePipeline(root, "after", actionPipelineSource("after", "after"));
  const finalizePath = writePipeline(root, "finalize", actionPipelineSource("finalize", "finalize"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .maxCost(1)
  .add(forEachPipeline({
    id: "children", name: "Children", items: ["P-01", "P-02"],
    pipeline: "./${childPath.slice(root.length + 1)}",
    afterEach: { pipeline: "./${afterPath.slice(root.length + 1)}" },
    afterAll: { pipeline: "./${finalizePath.slice(root.length + 1)}" },
  })).build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: {
      ...base.config,
      profiles: {
        ...base.config.profiles,
        coder: { backends: { [COST_BACKEND]: {} } },
      },
    },
  });

  const { run, outcome } = await executeParent(parentPath, root, "P", parentRunDirOf(root), true, context);
  expect(outcome.failed).toBe(true);
  expect(outcome.budgetExceeded).toBe(true);
  expect(run.steps[0]!.control?.total_cost_usd).toBeCloseTo(1, 10);
  expect(run.max_cost_usd).toBe(1);
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual(["after:P-01"]);

  const state = run.steps[0]!.orchestration!;
  const first = state.children.find((child) => child.key === "main:0")!;
  const second = state.children.find((child) => child.key === "main:1")!;
  expect(first.accountedCostUsd).toBeCloseTo(0.8, 10);
  expect(second.accountedCostUsd).toBeCloseTo(0.2, 10);
  expect(first.status).toBe("done");
  expect(second.status).toBe("failed");
  expect(state.children.some((child) => child.key === "afterEach:1")).toBe(false);
  expect(state.children.some((child) => child.key === "afterAll")).toBe(false);

  const childStateDir = pipelineRunsDir(
    "child",
    "P-02",
    buildPipelineContext({ cwd: root, ticket: "P-02", config: context.config, agentBackendRegistry: REGISTRY }),
  );
  const childState = readRunJson(join(childStateDir, second.runId!));
  expect(childState.max_cost_usd).toBeCloseTo(0.2, 10);
  expect(childState.steps[0].retries).toBe(0);
});

test("pipeline-orchestration: validates the integration contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-late-error-cost-"));
  costCalls.push({ ok: true, cost: 0.4 });
  const childPath = writePipeline(
    root,
    "paid-child",
    `
export default ({ pipeline, llmStep }) => pipeline("paid-child")
  .add(llmStep({ id: "work", name: "work", backend: ${JSON.stringify(COST_BACKEND)}, profile: "coder", options: { cost: 0.4 }, command: "work", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .maxCost(2)
  .add(forEachPipeline({
    id: "children",
    name: "Children",
    items: ["P-01"],
    pipeline: "./${childPath.slice(root.length + 1)}",
    afterEach: { pipeline: "./missing-after.ts" },
  }))
  .build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: {
      ...base.config,
      profiles: { ...base.config.profiles, coder: { backends: { [COST_BACKEND]: {} } } },
    },
  });
  const runDir = parentRunDirOf(root);

  const { run, outcome } = await executeParent(parentPath, root, "P", runDir, true, context);
  expect(outcome.failed).toBe(true);
  expect(runSpend(run).usd).toBeCloseTo(0.4, 10);
  expect(run.steps[0]!.control?.total_cost_usd).toBeCloseTo(0.4, 10);
  expect(run.total_control?.total_cost_usd).toBeCloseTo(0.4, 10);
  const snapshot = readRunJson(runDir);
  expect(snapshot.steps[0].control.total_cost_usd).toBeCloseTo(0.4, 10);
  expect(snapshot.total_control.total_cost_usd).toBeCloseTo(0.4, 10);
});

test("pipeline-orchestration: --budget on the parent lifts a child's own ceiling on resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-budget-approved-"));
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, llmStep, textArtifact }) => pipeline("child")
  .maxCost(1)
  .add(llmStep({ id: "a", name: "a", backend: ${JSON.stringify(COST_BACKEND)}, profile: "coder", options: { cost: 1 }, command: (ctx) => "write:" + ctx.paths.artifact("a.txt"), output: [textArtifact("a.txt")] }))
  .add(llmStep({ id: "b", name: "b", backend: ${JSON.stringify(COST_BACKEND)}, profile: "coder", options: { cost: 1 }, command: (ctx) => "write:" + ctx.paths.artifact("b.txt"), output: [textArtifact("b.txt")] }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .maxCost(5)
  .add(runPipeline({ id: "child", name: "child", pipeline: "./${childPath.slice(root.length + 1)}" }))
  .build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: { ...base.config, profiles: { ...base.config.profiles, coder: { backends: { [COST_BACKEND]: {} } } } },
  });
  const runDir = parentRunDirOf(root);

  // The child spends its own $1 cap on step "a" and stops with "rerun with --budget".
  const first = await executeParent(parentPath, root, "P", runDir, true, context);
  expect(first.outcome.budgetExceeded).toBe(true);
  // Durable on the parent too: its own ledger reads $1 of $5, and a resume would
  // otherwise launch the child again.
  expect(first.run.budget_exceeded).toBe(true);
  expect(first.run.steps[0]!.control?.total_cost_usd).toBeCloseTo(1, 10);

  // A resume without approval keeps the child pinned to its own cap.
  const plain = await executeParent(parentPath, root, "P", runDir, false, context);
  expect(plain.outcome.budgetExceeded).toBe(true);
  expect(plain.run.steps[0]!.control?.total_cost_usd).toBeCloseTo(1, 10);

  // `--budget` on the parent is the answer the message asked for: the child must
  // get to run step "b" under the parent's remaining budget.
  const { run: approvedRun } = await loadOrCreateRun({
    pipelinePath: parentPath,
    ticket: "P",
    runDir,
    fresh: false,
    context,
    maxCostUsd: 10,
    budgetApproved: true,
    worktree: false,
  });
  const approved = await executeRunSteps(approvedRun, { resuming: true }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(approvedRun, approved);
  expect(approved.budgetExceeded).toBe(false);
  expect(approved.failed).toBe(false);
  expect(approvedRun.budget_approved).toBe(true);
  expect(approvedRun.steps[0]!.control?.total_cost_usd).toBeCloseTo(2, 10);
  expect(approvedRun.steps[0]!.orchestration!.children[0]!.status).toBe("done");
});

/** Parent/child fixture on the unpriced backend: two child steps under a cap, so
 *  the second one can only run if the accounting stop was authorized. */
function unpricedComposition(root: string): { parentPath: string; context: PipelineContext } {
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, llmStep }) => pipeline("child")
  .maxCost(2)
  .add(llmStep({ id: "a", name: "a", backend: ${JSON.stringify(UNPRICED_BACKEND)}, profile: "coder", command: "a", rerunOnResume: true }))
  .add(llmStep({ id: "b", name: "b", backend: ${JSON.stringify(UNPRICED_BACKEND)}, profile: "coder", command: "b", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .maxCost(5)
  .add(runPipeline({ id: "child", name: "child", pipeline: "./${childPath.slice(root.length + 1)}" }))
  .build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: { ...base.config, profiles: { ...base.config.profiles, coder: { backends: { [UNPRICED_BACKEND]: {} } } } },
  });
  return { parentPath, context };
}

/** A fan-out over three tickets, each running one unpriced agent step, under a
 *  parent ceiling. One child is enough to make that ceiling unenforceable, so the
 *  question is what happens to the other two — and to the callbacks. */
function unpricedFanOut(root: string): { parentPath: string; context: PipelineContext } {
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, llmStep }) => pipeline("child")
  .add(llmStep({ id: "a", name: "a", backend: ${JSON.stringify(UNPRICED_BACKEND)}, profile: "coder", command: "a", rerunOnResume: true }))
  .build();
`,
  );
  const afterPath = writePipeline(
    root,
    "after",
    `
export default ({ pipeline, llmStep }) => pipeline("after")
  .add(llmStep({ id: "a", name: "a", backend: ${JSON.stringify(UNPRICED_BACKEND)}, profile: "coder", command: "after", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .maxCost(5)
  .add(forEachPipeline({
    id: "tickets",
    name: "Tickets",
    items: ["T-1", "T-2", "T-3"],
    pipeline: "./${childPath.slice(root.length + 1)}",
    afterEach: { pipeline: "./${afterPath.slice(root.length + 1)}" },
    afterAll: { pipeline: "./${afterPath.slice(root.length + 1)}" },
  }))
  .build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: { ...base.config, profiles: { ...base.config.profiles, coder: { backends: { [UNPRICED_BACKEND]: {} } } } },
  });
  return { parentPath, context };
}

test("pipeline-orchestration: a child stopped at its own accounting gate is the stop of an uncapped parent", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-child-unaccounted-"));
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, llmStep }) => pipeline("child")
  .maxCost(5)
  .add(llmStep({ id: "a", name: "a", backend: ${JSON.stringify(UNPRICED_BACKEND)}, profile: "coder", command: "a", rerunOnResume: true }))
  .add(llmStep({ id: "b", name: "b", backend: ${JSON.stringify(UNPRICED_BACKEND)}, profile: "coder", command: "b", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .add(runPipeline({ id: "child", name: "child", pipeline: "./${childPath.slice(root.length + 1)}" }))
  .build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: { ...base.config, profiles: { ...base.config.profiles, coder: { backends: { [UNPRICED_BACKEND]: {} } } } },
  });

  const { outcome } = await executeParent(parentPath, root, "P", parentRunDirOf(root), true, context);

  // No ceiling here, so the parent's own ledger decides nothing: only the child's
  // report says why the run ended.
  expect(outcome.costUnaccounted).toBe(true);
  expect(outcome.costUnaccountedStop).toBe(true);
  expect(outcome.budgetExceeded).toBe(false);
});

test("pipeline-orchestration: a group inside a forEachPipeline child runs its members side by side", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-group-"));
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, parallelize, llmStep }) => pipeline("child")
  .add(parallelize({ id: "audits", name: "Audits", steps: [
    llmStep({ id: "audits.a", name: "a", backend: ${JSON.stringify(OVERLAP_BACKEND)}, profile: "coder", command: "a", rerunOnResume: true }),
    llmStep({ id: "audits.b", name: "b", backend: ${JSON.stringify(OVERLAP_BACKEND)}, profile: "coder", command: "b", rerunOnResume: true }),
  ] }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .add(forEachPipeline({ id: "items", name: "Items", items: ["T-1"], pipeline: "./${childPath.slice(root.length + 1)}" }))
  .build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: { ...base.config, profiles: { ...base.config.profiles, coder: { backends: { [OVERLAP_BACKEND]: {} } } } },
  });
  overlapping.expected = 2;
  overlapping.arrived = 0;
  allArrived = new Promise<void>((resolve) => {
    overlapping.open = resolve;
  });

  const { run, outcome } = await executeParent(parentPath, root, "P", parentRunDirOf(root), true, context);

  expect(outcome.failed).toBe(false);
  expect(overlapping.arrived).toBe(2);
  expect(run.steps[0]!.orchestration!.children.map((child) => child.status)).toEqual(["done"]);
});

test("pipeline-orchestration: a fan-out stops spawning children once its ceiling is unenforceable", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-fanout-strict-"));
  const { parentPath, context } = unpricedFanOut(root);
  unpricedSpawns.length = 0;

  const { run: parent } = await loadOrCreateRun({
    pipelinePath: parentPath,
    ticket: "P",
    runDir: parentRunDirOf(root),
    fresh: true,
    context,
    worktree: false,
  });
  const outcome = await executeRunSteps(parent, { resuming: false }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(parent, outcome);

  // Exactly one child ran. The gate is the same decision step admission reads, so
  // the second item, its `afterEach`, and the `afterAll` were all withheld.
  expect(unpricedSpawns).toHaveLength(1);
  expect(outcome.costUnaccounted).toBe(true);
  expect(outcome.costUnaccountedStop).toBe(true);
  expect(outcome.budgetExceeded).toBe(false);
  expect(parent.status).toBe("FAIL");

  // The remaining work is left pending, not skipped and not failed: the fan-out
  // resumes where it stopped once the operator decides.
  const state = parent.steps[0]!.orchestration!;
  expect(state.items).toEqual(["T-1", "T-2", "T-3"]);
  expect(state.children.filter((child) => child.kind === "main")).toHaveLength(1);
  expect(state.children.map((child) => child.status)).toEqual(["done"]);
  expect(String(parent.steps[0]!.errors)).toContain("unaccounted");

  // The refused launches are journaled on the PARENT — the children they would
  // have created have no journal — and journaled ONCE, though three gates
  // (item 2, item 3, the `afterAll`) each observed the same stop.
  const events = readRunEvents(parent.run_dir).filter((event) => event.type === "run.cost.unaccounted");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ stepId: parent.steps[0]!.id, maxCostUsd: 5 });
  expect(readRunEvents(parent.run_dir).filter((event) => event.type === "run.budget.exceeded")).toHaveLength(0);
  // And the stop is the run's typed reason, not the failed node's sentence.
  expect(parent.outcome?.stopKind).toBe("cost-unaccounted");
}, 30_000);

test("pipeline-orchestration: an authorized fan-out runs every item and both callbacks", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-fanout-authorized-"));
  const { parentPath, context } = unpricedFanOut(root);
  unpricedSpawns.length = 0;

  const { run: parent } = await loadOrCreateRun({
    pipelinePath: parentPath,
    ticket: "P",
    runDir: parentRunDirOf(root),
    fresh: true,
    context,
    allowUnmetered: true,
    worktree: false,
  });
  const outcome = await executeRunSteps(parent, { resuming: false }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(parent, outcome);

  // Three items plus three `afterEach` plus one `afterAll`.
  expect(unpricedSpawns).toHaveLength(7);
  expect(outcome.costUnaccounted).toBe(false);
  expect(outcome.costUnaccountedStop).toBe(false);
  expect(outcome.failed).toBe(false);
  // Authorizing does not launder the uncertainty: the total stays a lower bound.
  expect(parent.cost_unaccounted).toBe(true);
}, 60_000);

test("pipeline-orchestration: re-reconciling a child that costs nothing new keeps its unknown price", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-zero-delta-"));
  const { parentPath, context } = unpricedComposition(root);
  const runDir = parentRunDirOf(root);
  unpricedSpawns.length = 0;

  // First pass: the child spends tokens at an unknown price, so the parent stops
  // before the child's second step and the node is reconciled once.
  const parent = writable(
    (
      await loadOrCreateRun({
        pipelinePath: parentPath,
        ticket: "P",
        runDir,
        fresh: true,
        context,
        worktree: false,
      })
    ).run,
  );
  const outcome = await executeRunSteps(parent, { resuming: false }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(parent, outcome);
  const ref = parent.steps[0]!.orchestration!.children[0]!;
  expect(parent.steps[0]!.control?.cost_unknown).toBe(true);
  expect(ref.accountedDurationMs).toBeGreaterThan(0);

  // Now force a second reconciliation of the same child with nothing new to
  // charge — the shape a resume produces once the deltas are zero — and with the
  // node's own totals gone, as a snapshot written before this node had control
  // data leaves them. The flag must survive: an unpriced subtree charged at $0.00
  // exact is the same lie in a smaller font.
  const { run: authorizedChild } = await loadOrCreateRun({
    pipelinePath: join(root, "child.ts"),
    ticket: "P",
    runDir: join(pipelineRunsDir("child", "P", context), ref.runId!),
    fresh: false,
    context,
    parentRunId: parent.runId,
    parentNodeId: parent.steps[0]!.id,
    allowUnmetered: true,
    worktree: false,
  });
  const childOutcome = await executeRunSteps(
    authorizedChild,
    { resuming: true },
    stepLoopDeps(NULL_RUN_OUTPUT),
    context,
  );
  finalizeRun(authorizedChild, childOutcome);
  expect(authorizedChild.status).toBe("PASS");

  ref.status = "running";
  ref.accountedCostUsd = 999;
  ref.accountedDurationMs = 999_999;
  delete parent.steps[0]!.control;
  delete parent.cost_unaccounted;
  updateStep(parent, parent.steps[0]!, "failed", "interruption after accounting");
  saveRun(parent);

  const second = await executeRunSteps(parent, { resuming: true }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(parent, second);

  const snapshot = readRunState(runDir)!;
  expect(snapshot.steps[0]?.control?.total_cost_usd).toBe(0);
  expect(snapshot.steps[0]?.control?.cost_unknown).toBe(true);
  expect(snapshot.cost_unaccounted).toBe(true);
}, 30_000);

test("pipeline-orchestration: an authorized root propagates the authorization to its children", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-unmetered-root-"));
  const { parentPath, context } = unpricedComposition(root);
  const runDir = parentRunDirOf(root);

  const { run: parent } = await loadOrCreateRun({
    pipelinePath: parentPath,
    ticket: "P",
    runDir,
    fresh: true,
    context,
    allowUnmetered: true,
    worktree: false,
  });
  expect(parent.allow_unmetered).toBe(true);
  const outcome = await executeRunSteps(parent, { resuming: false }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(parent, outcome);

  // The child never had the flag: it received the authorization through the
  // budget scope its root owns, so both of its steps ran.
  expect(outcome.failed).toBe(false);
  expect(outcome.costUnaccounted).toBe(false);
  const childRef = parent.steps[0]!.orchestration!.children[0]!;
  expect(childRef.status).toBe("done");
  const childSnapshot = readRunState(join(pipelineRunsDir("child", "P", context), childRef.runId!))!;
  expect(childSnapshot.allow_unmetered).toBe(true);
  expect(childSnapshot.cost_unaccounted).toBe(true);
  expect(childSnapshot.steps.map((step) => step.status)).toEqual(["done", "done"]);
  // Authorizing does not launder the uncertainty: the parent inherits it too.
  expect(parent.cost_unaccounted).toBe(true);
}, 30_000);

test("pipeline-orchestration: a composed child cannot authorize itself past a strict ancestor", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-unmetered-child-"));
  const { parentPath, context } = unpricedComposition(root);
  const runDir = parentRunDirOf(root);

  // A strict root: the child stops after its first unpriced attempt, and the
  // parent reports the accounting stop rather than a technical failure.
  const { run: parent } = await loadOrCreateRun({
    pipelinePath: parentPath,
    ticket: "P",
    runDir,
    fresh: true,
    context,
    worktree: false,
  });
  const outcome = await executeRunSteps(parent, { resuming: false }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(parent, outcome);
  expect(outcome.costUnaccounted).toBe(true);

  const childRef = parent.steps[0]!.orchestration!.children[0]!;
  const childDir = join(pipelineRunsDir("child", "P", context), childRef.runId!);
  const stopped = readRunState(childDir)!;
  expect(stopped.cost_unaccounted).toBe(true);
  expect(stopped.allow_unmetered).toBeUndefined();
  expect(stopped.steps.map((step) => step.status)).toEqual(["done", "pending"]);

  // Resuming the child DIRECTLY with the flag must not weaken the capped strict
  // policy its ancestor imposed: the authorization belongs to the run that owns
  // the budget scope, and is refused here.
  const childPath = join(root, "child.ts");
  const { run: resumedChild } = await loadOrCreateRun({
    pipelinePath: childPath,
    ticket: "P",
    runDir: childDir,
    fresh: false,
    context,
    allowUnmetered: true,
    worktree: false,
  });
  expect(resumedChild.allow_unmetered).toBeUndefined();
  expect(resumedChild.cost_unaccounted).toBe(true);
  const childOutcome = await executeRunSteps(resumedChild, { resuming: true }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  expect(childOutcome.costUnaccounted).toBe(true);
  expect(resumedChild.steps.map((step) => step.status)).toEqual(["done", "pending"]);
}, 30_000);

/** Parent whose orchestration node already names a child run, as the parent
 *  persists it before booting the child. `started` marks the ref `startedAt`
 *  in the snapshot alone, without any journal event. */
async function parentWithNamedChild(root: string, started: boolean) {
  const childPath = writePipeline(root, "child", actionPipelineSource("child", "child"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, forEachPipeline }) => pipeline("parent")
  .add(forEachPipeline({
    id: "children", name: "Children", items: ["P-01"], pipeline: "./${childPath.slice(root.length + 1)}",
  })).build();
`,
  );
  const parentRunDir = parentRunDirOf(root);
  const context = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const parent = writable(
    (
      await loadOrCreateRun({
        pipelinePath: parentPath,
        ticket: "P",
        runDir: parentRunDir,
        fresh: true,
        context,
        worktree: false,
      })
    ).run,
  );
  const parentStep = parent.steps[0]!;
  const childRunId = `named-child-${basename(root)}`;
  parentStep.status = "running";
  parentStep.orchestration = {
    kind: "forEachPipeline",
    items: ["P-01"],
    children: [
      {
        key: "main:0",
        kind: "main",
        pipeline: `./${childPath.slice(root.length + 1)}`,
        ticket: "P-01",
        runId: childRunId,
        status: "running",
        accountedCostUsd: 0,
        ...(started ? { startedAt: "2026-01-01T00:00:00.000Z" } : {}),
      },
    ],
  };
  saveRun(parent);
  const childContext = buildPipelineContext({ cwd: root, ticket: "P-01", agentBackendRegistry: REGISTRY });
  const childRunDir = join(pipelineRunsDir("child", "P-01", childContext), childRunId);
  return { parentPath, parentRunDir, childRunDir, childRunId };
}

/** Lose a run's journal, as a crash or a hand cleanup would. */
function dropJournal(runId: string): void {
  withRunsDb({}, (db) => db.run("DELETE FROM run_events WHERE run_id = ?", [runId]));
}

// Invariant (S6): a child identity whose reference has `startedAt` is never
// reused for a fresh child. The parent records the runId before booting the
// child, so the runId alone allows a retry; `startedAt` forbids it.
test("invariant: a started child with a lost child snapshot never starts a second child under that identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-invariant-child-identity-"));
  const { parentPath, parentRunDir, childRunDir, childRunId } = await parentWithNamedChild(root, true);
  dropJournal(basename(parentRunDir));

  const { run, outcome } = await executeParent(parentPath, root, "P", parentRunDir, false);

  expect(outcome.failed).toBe(true);
  const child = run.steps[0]!.orchestration!.children[0]!;
  expect(child.status).toBe("failed");
  expect(child.outcome?.reason).toMatch(/Cannot resume selected snapshot/);
  // The child's step never ran, and no run directory was created for the identity.
  expect(existsSync(join(root, "trace.log"))).toBe(false);
  expect(existsSync(childRunDir)).toBe(false);
  expect(readRunRowOf(childRunId)).toBeNull();
});

// Invariant: a reference bound to a run id without `startedAt` is a crash
// between `bindChildRun` and the child boot. The next generation retries
// the initialization under the SAME id, and the child runs exactly once.
test("invariant: a child bound but never started is retried under the same identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-invariant-child-bound-"));
  const { parentPath, parentRunDir, childRunDir, childRunId } = await parentWithNamedChild(root, false);

  const { run, outcome } = await executeParent(parentPath, root, "P", parentRunDir, false);

  expect(outcome.failed).toBe(false);
  expect(run.status).toBe("PASS");
  const ref = run.steps[0]!.orchestration!.children[0]!;
  expect(ref).toMatchObject({ status: "done", runId: childRunId });
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual(["child:P-01"]);
  expect(readRunRowOf(childRunId)?.logDir).toBe(childRunDir);
  const events = readRunEvents(parentRunDir);
  expect(events.filter((event) => event.type === "pipeline.child.started").map((event) => event.childRunId)).toEqual([
    childRunId,
  ]);
  expect(events.filter((event) => event.type === "pipeline.child.finished")).toHaveLength(1);
});

// Invariant (S6, S2): with the parent's journal gone, the ref's `startedAt` alone
// binds the re-entered node to the child it already started; no second child runs.
test("invariant: without the parent's journal, a started child ref is re-entered without starting a second child", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-invariant-child-no-journal-"));
  const childPath = writePipeline(root, "child", actionPipelineSource("child", "child"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .add(runPipeline({ id: "child", name: "child", pipeline: "./${childPath.slice(root.length + 1)}" }))
  .build();
`,
  );
  const runDir = parentRunDirOf(root);
  const first = await executeParent(parentPath, root, "P", runDir, true);
  expect(first.run.status).toBe("PASS");
  const firstStep = writable(first.run.steps[0]!);
  const ref = firstStep.orchestration!.children[0]!;
  expect(ref.startedAt).toBeString();
  const runId = ref.runId!;
  const { startedAt } = ref;

  ref.status = "running";
  updateStep(first.run, firstStep, "failed", "crash before settlement");
  writable(first.run).status = "RUNNING";
  saveRun(writable(first.run));
  dropJournal(first.run.runId!);

  const resumed = await executeParent(parentPath, root, "P", runDir, false);

  expect(resumed.run.status).toBe("PASS");
  expect(resumed.run.steps[0]!.orchestration!.children[0]).toMatchObject({ status: "done", runId, startedAt });
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual(["child:P"]);
  const childContext = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  expect(readdirSync(pipelineRunsDir("child", "P", childContext))).toEqual([runId]);
  const started = readRunEvents(runDir).filter((event) => event.type === "pipeline.child.started");
  expect(started.map((event) => event.childRunId)).toEqual([runId]);
});

/** A `runPipeline` parent over a one-step priced child, with the profile the cost
 *  backend needs. */
function pricedComposition(root: string, childCost: number): { parentPath: string; context: PipelineContext } {
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, llmStep }) => pipeline("child")
  .add(llmStep({ id: "a", name: "a", backend: ${JSON.stringify(COST_BACKEND)}, profile: "coder", options: { cost: ${childCost} }, command: "a", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .add(runPipeline({ id: "child", name: "child", pipeline: "./${childPath.slice(root.length + 1)}" }))
  .build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "P",
    agentBackendRegistry: REGISTRY,
    config: { ...base.config, profiles: { ...base.config.profiles, coder: { backends: { [COST_BACKEND]: {} } } } },
  });
  return { parentPath, context };
}

// A crash between the child's own verdict and the parent's settlement: the child
// snapshot is PASS, the parent reference still says `running` and its accounting
// is behind. The resume settles the child WITHOUT running it again, and the
// reconciliation charges the difference the snapshot missed — once.
test("pipeline-orchestration: a child already finished is settled without running again, and charged once", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-finished-child-"));
  const { parentPath, context } = pricedComposition(root, 1);
  const runDir = parentRunDirOf(root);
  costCalls.length = 0;

  const first = await executeParent(parentPath, root, "P", runDir, true, context);
  expect(first.run.status).toBe("PASS");
  const firstStep = writable(first.run.steps[0]!);
  const firstDuration = firstStep.control?.duration_ms ?? 0;
  expect(firstStep.control?.total_cost_usd).toBeCloseTo(1, 10);
  expect(firstDuration).toBeGreaterThan(0);
  const ref = firstStep.orchestration!.children[0]!;
  expect(ref.status).toBe("done");
  expect(ref.accountedCostUsd).toBeCloseTo(1, 10);
  expect(ref.accountedDurationMs).toBe(firstDuration);

  // Roll the parent back to the crash window: reference running, nothing charged.
  ref.status = "running";
  ref.accountedCostUsd = 0;
  delete ref.accountedDurationMs;
  delete ref.accountedUsage;
  delete firstStep.control;
  delete firstStep.usage;
  updateStep(first.run, firstStep, "failed", "crash before settlement");
  writable(first.run).status = "RUNNING";
  saveRun(writable(first.run));
  const childState = join(pipelineRunsDir("child", "P", context), ref.runId!);
  const childBytes = readRunRowOf(childState)?.stateJson;
  expect(childBytes).toBeDefined();
  expect(readRunState(childState)?.status).toBe("PASS");

  // A second launch of the child would hit this trap and fail the run.
  costCalls.push({ ok: false, cost: 5 });
  const resumed = await executeParent(parentPath, root, "P", runDir, false, context);
  costCalls.length = 0;

  // S10: the parent settles its ref from the PASS child without writing it.
  expect(readRunRowOf(childState)?.stateJson).toBe(childBytes);
  expect(resumed.run.status).toBe("PASS");
  expect(runSpend(resumed.run).usd).toBeCloseTo(1, 10);
  const step = resumed.run.steps[0]!;
  expect(step.control?.total_cost_usd).toBeCloseTo(1, 10);
  expect(step.control?.duration_ms).toBe(firstDuration);
  expect(step.orchestration!.children[0]).toMatchObject({
    status: "done",
    runId: ref.runId,
    accountedCostUsd: 1,
    accountedDurationMs: firstDuration,
  });
  const events = readRunEvents(runDir);
  // One child identity, started once per generation, finished once per
  // generation; the second reconciliation posts the difference the snapshot lost.
  expect(new Set(events.filter((e) => e.type === "pipeline.child.started").map((e) => e.childRunId)).size).toBe(1);
  expect(events.filter((e) => e.type === "pipeline.child.finished").map((e) => e.status)).toEqual(["done", "done"]);
  expect(events.filter((e) => e.type === "pipeline.child.cost.reconciled").map((e) => e.deltaCostUsd)).toEqual([1, 1]);
});

function twoStepActionPipelineSource(name: string): string {
  return `
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const trace = (label) => ctx => { appendFileSync(join(ctx.cwd, "trace.log"), label + ":" + (ctx.ticket ?? "-") + "\\n"); };
export default ({ pipeline, actionStep }) => pipeline(${JSON.stringify(name)})
  .add(actionStep({ id: "a", name: "a", run: trace("a"), describe: "a", rerunOnResume: true }))
  .add(actionStep({ id: "b", name: "b", run: trace("b"), describe: "b", rerunOnResume: true }))
  .build();
`;
}

// An interrupted child (SIGINT while its first step ran) is resumed by the parent
// under the same identity: the interrupted step is replayed, the pending one
// runs, and the reference settles `done`.
test("pipeline-orchestration: an interrupted child is resumed under its identity and settled", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-interrupted-child-"));
  const childPath = writePipeline(root, "child", twoStepActionPipelineSource("child"));
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .add(runPipeline({ id: "child", name: "child", pipeline: "./${childPath.slice(root.length + 1)}", ticket: "C-1" }))
  .build();
`,
  );
  const parentRunDir = parentRunDirOf(root);
  const context = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const parent = writable(
    (
      await loadOrCreateRun({
        pipelinePath: parentPath,
        ticket: "P",
        runDir: parentRunDir,
        fresh: true,
        context,
        worktree: false,
      })
    ).run,
  );
  const parentStep = parent.steps[0]!;
  const childRunId = `interrupted-child-${basename(root)}`;
  const childContext = buildPipelineContext({ cwd: root, ticket: "C-1", agentBackendRegistry: REGISTRY });
  const childRunDir = join(pipelineRunsDir("child", "C-1", childContext), childRunId);
  seedRun(
    {
      schemaVersion: 2,
      runId: childRunId,
      name: "child",
      ticket: "C-1",
      pipeline: "child",
      pipeline_path: childPath,
      status: "ABORTED",
      aborted: true,
      outcome: { phase: "a", reason: "interrupted", logPath: null, resumable: true },
      parentRunId: parent.runId,
      parentNodeId: parentStep.id,
      rootRunId: parent.rootRunId,
      budgetScopeId: parent.budgetScopeId,
      steps: [
        { id: "a", status: "aborted", retries: 0 },
        { id: "b", status: "pending", retries: 0 },
      ],
    } as unknown as PersistedRun,
    { cwd: root, logDir: childRunDir },
  );
  parentStep.status = "aborted";
  parentStep.orchestration = {
    kind: "runPipeline",
    children: [
      {
        key: "main",
        kind: "main",
        pipeline: `./${childPath.slice(root.length + 1)}`,
        ticket: "C-1",
        runId: childRunId,
        status: "running",
        accountedCostUsd: 0,
      },
    ],
  };
  saveRun(parent);
  appendRunEvent(parent, "pipeline.child.started", {
    parentNodeId: parentStep.id,
    childRunId,
    childPipeline: "child",
    childTicket: "C-1",
  });

  const resumed = await executeParent(parentPath, root, "P", parentRunDir, false, context);

  expect(resumed.run.status).toBe("PASS");
  expect(resumed.run.steps[0]!.orchestration!.children[0]).toMatchObject({ status: "done", runId: childRunId });
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual(["a:C-1", "b:C-1"]);
  const childState = readRunState(childRunDir)!;
  expect(childState.status).toBe("PASS");
  expect(childState.aborted).toBeFalsy();
  expect(childState.steps.map((step) => step.status)).toEqual(["done", "done"]);
});

/** root ─runPipeline─▶ mid ─runPipeline─▶ leaf. The leaf spends $1 on a priced
 *  step, then fails on an action step until a marker file appears, then spends
 *  $1 more: the whole tree fails once and resumes once. */
function nestedComposition(root: string): { rootPath: string; context: PipelineContext } {
  const leafPath = writePipeline(
    root,
    "leaf",
    `
import { existsSync } from "node:fs";
import { join } from "node:path";

export default ({ pipeline, llmStep, actionStep, textArtifact }) => pipeline("leaf")
  .add(llmStep({ id: "a", name: "a", backend: ${JSON.stringify(COST_BACKEND)}, profile: "coder", options: { cost: 1 }, command: (ctx) => "write:" + ctx.paths.artifact("a.txt"), output: [textArtifact("a.txt")] }))
  .add(actionStep({ id: "gate", name: "gate", run: ctx => { if (!existsSync(join(ctx.cwd, "go"))) throw new Error("not yet"); }, describe: "gate", rerunOnResume: true }))
  .add(llmStep({ id: "b", name: "b", backend: ${JSON.stringify(COST_BACKEND)}, profile: "coder", options: { cost: 1 }, command: (ctx) => "write:" + ctx.paths.artifact("b.txt"), output: [textArtifact("b.txt")] }))
  .build();
`,
  );
  const midPath = writePipeline(
    root,
    "mid",
    `
export default ({ pipeline, runPipeline }) => pipeline("mid")
  .add(runPipeline({ id: "leaf", name: "leaf", pipeline: "./${leafPath.slice(root.length + 1)}", ticket: "L-1" }))
  .build();
`,
  );
  const rootPath = writePipeline(
    root,
    "root",
    `
export default ({ pipeline, runPipeline }) => pipeline("root")
  .add(runPipeline({ id: "mid", name: "mid", pipeline: "./${midPath.slice(root.length + 1)}", ticket: "M-1" }))
  .build();
`,
  );
  const base = buildPipelineContext({ cwd: root, ticket: "R", agentBackendRegistry: REGISTRY });
  const context = buildPipelineContext({
    cwd: root,
    ticket: "R",
    agentBackendRegistry: REGISTRY,
    config: { ...base.config, profiles: { ...base.config.profiles, coder: { backends: { [COST_BACKEND]: {} } } } },
  });
  return { rootPath, context };
}

function childEvents(runDir: string) {
  const events = readRunEvents(runDir);
  return {
    startedIds: [...new Set(events.filter((e) => e.type === "pipeline.child.started").map((e) => e.childRunId))],
    finished: events.filter((e) => e.type === "pipeline.child.finished").map((e) => e.status),
    deltas: events.filter((e) => e.type === "pipeline.child.cost.reconciled").map((e) => e.deltaCostUsd),
  };
}

// A nested tree resumed from the root: every level re-enters its child under the
// same identity, is charged by difference, and ends with the leaf's figures —
// cost and duration — at every level.
test("pipeline-orchestration: a nested tree resumes under the same identities and is charged once per level", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-nested-"));
  const { rootPath, context } = nestedComposition(root);
  const runDir = join(root, `root-run-${basename(root)}`);
  costCalls.length = 0;

  const first = await executeParent(rootPath, root, "R", runDir, true, context);
  expect(first.run.status).toBe("FAIL");
  expect(runSpend(first.run).usd).toBeCloseTo(1, 10);
  const midRef = first.run.steps[0]!.orchestration!.children[0]!;
  expect(midRef.status).toBe("failed");
  expect(midRef.accountedCostUsd).toBeCloseTo(1, 10);
  expect(first.run.steps[0]!.control?.total_cost_usd).toBeCloseTo(1, 10);

  writeFileSync(join(root, "go"), "");
  const resumed = await executeParent(rootPath, root, "R", runDir, false, context);

  expect(resumed.run.status).toBe("PASS");
  expect(runSpend(resumed.run).usd).toBeCloseTo(2, 10);
  const rootStep = resumed.run.steps[0]!;
  expect(rootStep.control?.total_cost_usd).toBeCloseTo(2, 10);
  const resumedMidRef = rootStep.orchestration!.children[0]!;
  expect(resumedMidRef).toMatchObject({ status: "done", runId: midRef.runId, accountedCostUsd: 2 });

  // Middle level: same identity for the leaf across both generations, charged
  // $1 then $1, and carrying the leaf's figures.
  const midContext = buildPipelineContext({ cwd: root, ticket: "M-1", agentBackendRegistry: REGISTRY });
  const midRunDir = join(pipelineRunsDir("mid", "M-1", midContext), midRef.runId!);
  const mid = readRunState(midRunDir)!;
  expect(mid.status).toBe("PASS");
  const leafRef = mid.steps[0]!.orchestration!.children[0]!;
  expect(leafRef).toMatchObject({ status: "done", accountedCostUsd: 2 });
  expect(mid.steps[0]!.control?.total_cost_usd).toBeCloseTo(2, 10);
  const leafContext = buildPipelineContext({ cwd: root, ticket: "L-1", agentBackendRegistry: REGISTRY });
  const leaf = readRunState(join(pipelineRunsDir("leaf", "L-1", leafContext), leafRef.runId!))!;
  expect(leaf.status).toBe("PASS");
  expect(leaf.total_control?.total_cost_usd).toBeCloseTo(2, 10);
  // Durations travel with the dollars: the leaf's time is the mid node's time,
  // and the mid run's time is the root node's time.
  const leafDuration = leaf.total_control!.duration_ms;
  expect(leafDuration).toBeGreaterThan(0);
  expect(mid.steps[0]!.control?.duration_ms).toBe(leafDuration);
  expect(leafRef.accountedDurationMs).toBe(leafDuration);
  expect(rootStep.control?.duration_ms).toBe(mid.total_control!.duration_ms);
  expect(resumedMidRef.accountedDurationMs).toBe(mid.total_control!.duration_ms);

  expect(childEvents(runDir)).toEqual({
    startedIds: [midRef.runId!],
    finished: ["failed", "done"],
    deltas: [1, 1],
  });
  expect(childEvents(midRunDir)).toEqual({
    startedIds: [leafRef.runId!],
    finished: ["failed", "done"],
    deltas: [1, 1],
  });
});

// A SIGINT while a child step runs. The child's action step plays the signal
// handler (`installChildKillHandlers` minus the process exit): it requests the
// abort on the scope the parent and the child share and persists it for every
// active run. Neither loop may spawn anything afterwards, and both snapshots
// must carry the interruption.
test("pipeline-orchestration: an abort during a child step stops the child and the parent without a new spawn", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-abort-"));
  // The pipeline module runs in this process but cannot import the test's scope:
  // it reaches the handler through a per-test global, removed at the end.
  const hook = `lanceNuitAbortHook_${process.pid}`;
  const childPath = writePipeline(
    root,
    "child",
    `
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const trace = (label) => ctx => { appendFileSync(join(ctx.cwd, "trace.log"), label + ":" + (ctx.ticket ?? "-") + "\\n"); };
export default ({ pipeline, actionStep }) => pipeline("child")
  .add(actionStep({ id: "a", name: "a", run: ctx => { trace("a")(ctx); globalThis[${JSON.stringify(hook)}](); }, describe: "a", rerunOnResume: true }))
  .add(actionStep({ id: "b", name: "b", run: trace("b"), describe: "b", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .add(runPipeline({ id: "child", name: "child", pipeline: "./${childPath.slice(root.length + 1)}", ticket: "C-1" }))
  .build();
`,
  );
  const runDir = parentRunDirOf(root);
  const context = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const { run: parent } = await loadOrCreateRun({
    pipelinePath: parentPath,
    ticket: "P",
    runDir,
    fresh: true,
    context,
    worktree: false,
  });
  const abort = createAbortScope();
  let activeAtSignal: string[] = [];
  (globalThis as Record<string, unknown>)[hook] = () => {
    abort.requestAbort("SIGINT");
    activeAtSignal = abort.activeRuns().map((active) => active.pipeline);
    for (const active of abort.activeRuns()) abortRun(active, "SIGINT");
  };
  try {
    const outcome = await executeRunSteps(parent, { resuming: false, abort }, stepLoopDeps(NULL_RUN_OUTPUT), context);
    finalizeRun(parent, outcome);
  } finally {
    delete (globalThis as Record<string, unknown>)[hook];
  }

  // Innermost first: the handler persists the child before the parent.
  expect(activeAtSignal).toEqual(["child", "parent"]);
  // Step `b` of the child never ran: no spawn after the request.
  expect(readFileSync(join(root, "trace.log"), "utf8").trim().split("\n")).toEqual(["a:C-1"]);
  expect(parent.status).toBe("ABORTED");
  expect(parent.steps[0]!.status).toBe("aborted");
  const ref = parent.steps[0]!.orchestration!.children[0]!;
  const childContext = buildPipelineContext({ cwd: root, ticket: "C-1", agentBackendRegistry: REGISTRY });
  const child = readRunState(join(pipelineRunsDir("child", "C-1", childContext), ref.runId!))!;
  expect(child.status).toBe("ABORTED");
  expect(child.aborted).toBe(true);
  expect(child.steps.map((step) => step.status)).toEqual(["aborted", "pending"]);
  // Nothing in the scope once both loops have returned.
  expect(abort.activeRuns()).toEqual([]);
});

// Same interruption seen from the scope alone: the handler has not persisted the
// abort on the parent yet, so the node's own answer must not become the run's stop.
test("pipeline-orchestration: an abort seen only on the scope is not reported as the parent's stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-abort-scope-"));
  const hook = `lanceNuitAbortScopeHook_${process.pid}`;
  const childPath = writePipeline(
    root,
    "child",
    `
export default ({ pipeline, actionStep }) => pipeline("child")
  .add(actionStep({ id: "a", name: "a", run: () => { globalThis[${JSON.stringify(hook)}](); }, describe: "a", rerunOnResume: true }))
  .add(actionStep({ id: "b", name: "b", run: () => {}, describe: "b", rerunOnResume: true }))
  .build();
`,
  );
  const parentPath = writePipeline(
    root,
    "parent",
    `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .add(runPipeline({ id: "child", name: "child", pipeline: "./${childPath.slice(root.length + 1)}", ticket: "C-1" }))
  .build();
`,
  );
  const context = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
  const { run: parent } = await loadOrCreateRun({
    pipelinePath: parentPath,
    ticket: "P",
    runDir: parentRunDirOf(root),
    fresh: true,
    context,
    worktree: false,
  });
  const abort = createAbortScope();
  (globalThis as Record<string, unknown>)[hook] = () => abort.requestAbort("SIGINT");
  try {
    const outcome = await executeRunSteps(parent, { resuming: false, abort }, stepLoopDeps(NULL_RUN_OUTPUT), context);

    expect(outcome.stopped).toBe(false);
    expect(outcome.failed).toBe(false);
  } finally {
    delete (globalThis as Record<string, unknown>)[hook];
    rmSync(root, { recursive: true, force: true });
  }
});

test("pipeline-orchestration: a resumed child re-admits its done steps, and their stamps decide", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-reconcile-"));
  try {
    writePipeline(
      root,
      "child",
      `
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export default ({ pipeline, actionStep, textArtifact }) => {
  const delivered = textArtifact("delivered.txt");
  return pipeline("child")
    .add(
      actionStep({ id: "produce", name: "produce", describe: "produce", output: [delivered],
        run: async (ctx) => { appendFileSync(join(ctx.cwd, "trace.log"), "produce\\n"); await delivered.write(ctx, "done\\n"); } }),
      actionStep({ id: "check", name: "check", describe: "check", rerunOnResume: true,
        run: (ctx) => { if (existsSync(join(ctx.cwd, "fail-check"))) throw new Error("check: forced failure"); } }),
    )
    .build();
};
`,
    );
    const parentPath = writePipeline(
      root,
      "parent",
      `
export default ({ pipeline, runPipeline }) => pipeline("parent")
  .add(runPipeline({ id: "child", name: "Child", pipeline: "./child.ts" })).build();
`,
    );
    const runDir = parentRunDirOf(root);
    writeFileSync(join(root, "fail-check"), "");
    const failed = await executeParent(parentPath, root, "P", runDir, true);
    expect(failed.run.status).toBe("FAIL");
    rmSync(join(root, "fail-check"));

    const resumed = await executeParent(parentPath, root, "P", runDir, false);

    expect(resumed.run.status).toBe("PASS");
    expect(readFileSync(join(root, "trace.log"), "utf8")).toBe("produce\n");
    const childRun = resumed.run.steps[0]!.orchestration!.children[0]!;
    const childCtx = buildPipelineContext({ cwd: root, ticket: "P", agentBackendRegistry: REGISTRY });
    const childEvents = readRunEvents(join(pipelineRunsDir("child", "P", childCtx), childRun.runId!));
    // A done step is re-admitted: its stamp, not its status, skips it.
    expect(childEvents.filter((event) => event.type === "step.skipped")).toEqual([
      expect.objectContaining({ stepId: "produce", reason: "up to date" }),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a composed pipeline runs where its parent runs: in the worktree when the parent does", () => {
  const parent = buildPipelineContext({
    cwd: tmpdir(),
    ticket: "P-01",
    worktree: true,
    agentBackendRegistry: REGISTRY,
  });

  expect(childContext(parent, "P-01").worktree).toBe(true);
});

test("ctx.runId names the executing run, its own in a composed child, and is absent outside a run", async () => {
  const root = mkdtempSync(join(tmpdir(), "pipeline-compose-run-id-"));
  try {
    const record = (label: string) =>
      `actionStep({ id: "${label}", name: "${label}", describe: "${label}", rerunOnResume: true, run: ctx => { appendFileSync(join(ctx.cwd, "run-ids.log"), "${label}:" + ctx.runId + "\\n"); } })`;
    const childPath = writePipeline(
      root,
      "child",
      `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
export default ({ pipeline, actionStep }) => pipeline("child").add(${record("child")}).build();
`,
    );
    const parentPath = writePipeline(
      root,
      "parent",
      `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
export default ({ pipeline, runPipeline, actionStep }) => pipeline("parent")
  .add(${record("parent")}, runPipeline({ id: "child", name: "Child", pipeline: "./${childPath.slice(root.length + 1)}" }))
  .build();
`,
    );

    const { run } = await executeParent(parentPath, root, "P", parentRunDirOf(root), true);

    expect(run.status).toBe("PASS");
    const childRunId = run.steps[1]!.orchestration!.children[0]!.runId!;
    expect(childRunId).not.toBe(run.runId);
    expect(readFileSync(join(root, "run-ids.log"), "utf8").trim().split("\n")).toEqual([
      `parent:${run.runId}`,
      `child:${childRunId}`,
    ]);
    expect(buildPipelineContext({ cwd: root, agentBackendRegistry: REGISTRY }).runId).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
