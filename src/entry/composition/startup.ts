//
// Everything that happens BEFORE the first step runs: argument parsing, the
// no-pipeline commands, run-argument validation, boot, the one-per-process
// pipeline load, the approval or rejection decision, and the dispatch decision point.
//
// Each phase RETURNS its outcome instead of calling `process.exit`. The entry
// point owns the single exit, which is what makes these phases testable: a test
// can assert "this argv exits 1 with that message" without a process boundary.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Pipeline } from "../../definition/index.js";
import { loadPipelineDefinition } from "../../definition/index.js";
import { checkForkSource, runDispatch, selectDispatch, validateDispatchArgs } from "../../execution/index.js";
import {
  createRunStateStore,
  type ForkSource,
  latestRunHolder,
  type RunStateStore,
  selectForkSource,
} from "../../run/index.js";
import { enclosingKitProjectRoot, KIT_DIR } from "../../shared/env/kit-paths.js";
import type { PipelineContext } from "../../shared/language/context.js";
import { errorMessage } from "../../shared/lib/errors.js";
import { log } from "../../shared/runtime/logging.js";
import { type ApprovalDecision, type RecordedApproval, recordApproval } from "../../work-items/index.js";
import { runBoot } from "../boot/step.js";
import { parseRunnerArgs } from "../cli/parse.js";
import { CliError, type RunnerArgs } from "../cli-options.js";
import {
  describeRecordedApproval,
  describeRecordedRejection,
  rejectSubject,
  resolveApprovableArtifact,
} from "../commands/approval-subject.js";
import { COMMANDS } from "../commands/command.js";
import type { WorktreeSpec } from "../env/worktree.js";
import { composeRunnerRegistries } from "./registries.js";

/** A ticket reaches the filesystem (context paths, worktree directory) before any
 *  guard downstream, so its shape is validated before boot, never after. */
const TICKET_SHAPE = /^[\w-]+(\/[\w-]+)*$/;

/** State a normal run needs, once every pre-run phase has succeeded. */
export interface ReadyRun {
  args: RunnerArgs;
  context: PipelineContext;
  pipelineDef: Pipeline;
  pipelinePath: string;
  stateStore: RunStateStore;
  worktreeMode: boolean;
  /** The run `--start-at` forks, checked before any decision was recorded. */
  forkSource?: ForkSource;
  /** Set when `--approve` or `--reject` recorded a decision that the run must journal. */
  recordedDecision?: ApprovalDecision;
  /** Set only in the process that entered the worktree, which owns its stack. */
  enteredWorktree?: WorktreeSpec;
}

export type StartupOutcome = { kind: "exit"; code: number } | { kind: "run"; ready: ReadyRun };

export type ParseOutcome = { kind: "args"; args: RunnerArgs } | { kind: "error"; message: string };

/** Parse argv, turning the parser's usage errors into a reportable message. */
export function parseArgs(argv: string[]): ParseOutcome {
  try {
    return { kind: "args", args: parseRunnerArgs(argv) };
  } catch (error) {
    if (error instanceof CliError) return { kind: "error", message: error.message };
    throw error;
  }
}

/** Run the first matching no-pipeline command, if any. Returns its exit code. */
export async function runEarlyCommand(args: RunnerArgs): Promise<number | undefined> {
  for (const command of COMMANDS) {
    if (args[command.key] === true) return await command.run(args, { composeRegistries: composeRunnerRegistries });
  }
  return undefined;
}

/** Validate the arguments a run (as opposed to a command) requires. */
export function checkRunArgs(args: RunnerArgs): string | undefined {
  const dispatchError = validateDispatchArgs(args);
  if (dispatchError) return dispatchError;
  if (args.ticket && !TICKET_SHAPE.test(args.ticket)) {
    return "Ticket must be a simple identifier (PROJ-28) or work-item path (exports/PROJ-1478) — no spaces; segments [a-zA-Z0-9_-] separated by /.";
  }
  return undefined;
}

/**
 * Check `--start-at` and `--until` against the loaded pipeline, before anything
 * is recorded or spawned: under `--scan`, a typo would otherwise stop every
 * child at boot, and an `--approve` would be written before the typo is seen.
 */
export function checkStepBounds(args: RunnerArgs, pipelineDef: Pipeline): string | undefined {
  const ids = pipelineDef.steps.map((step) => step.id);
  if (args.startAt !== undefined && !ids.includes(args.startAt)) {
    return `--start-at: step "${args.startAt}" not found in pipeline "${pipelineDef.name}" (steps: ${ids.join(", ")}).`;
  }
  if (args.until === undefined) return undefined;
  const bound = ids.indexOf(args.until);
  if (bound < 0) {
    return `--until: step "${args.until}" not found in pipeline "${pipelineDef.name}" (steps: ${ids.join(", ")}).`;
  }
  // A fork keeps every step before its start as it is, so a bound among them is
  // already reached: the run would stop without running anything.
  const start = args.startAt === undefined ? -1 : ids.indexOf(args.startAt);
  if (start > bound) {
    return `--until: step "${args.until}" comes before --start-at step "${args.startAt}" in pipeline "${pipelineDef.name}": nothing would run.`;
  }
  return undefined;
}

/**
 * Refuse a run whose working directory has drifted inside an existing kit.
 *
 * A shell keeps its directory between commands, so a `cd` made for an unrelated
 * lookup can still be in place when the runner is invoked. Since every path the
 * runner owns is resolved from `cwd`, the run would then quietly build a nested
 * kit — its own history, its own lock — rather than reporting the mistake. Named
 * here rather than fixed silently: guessing the intended root would make the same
 * command mean different things depending on where it was typed.
 */
export function checkRunCwd(cwd: string = process.cwd()): string | undefined {
  const root = enclosingKitProjectRoot(cwd);
  if (!root) return undefined;
  const known = existsSync(resolve(root, KIT_DIR));
  return (
    `Refusing to run from inside ${KIT_DIR}/ — paths are resolved from the current ` +
    `directory, so this run would create a nested ${KIT_DIR}/ instead of using the real one.\n` +
    `  cwd:      ${resolve(cwd)}\n` +
    (known ? `  run from: ${root}` : `  ${root} is not a project root either — cd to the project first.`)
  );
}

export type ForkOutcome = { kind: "ok"; source?: ForkSource } | { kind: "error"; message: string };

/**
 * Select and check the run `--start-at` forks. Read-only, and run before any
 * decision is recorded: a refusal leaves no decision, no run directory, and the
 * source untouched.
 */
export async function checkFork(
  args: RunnerArgs,
  pipelineDef: Pipeline,
  context: PipelineContext,
): Promise<ForkOutcome> {
  if (args.startAt === undefined) return { kind: "ok" };
  let source: ForkSource;
  try {
    source = selectForkSource(pipelineDef.name, args.ticket, args.runId, context);
  } catch (error) {
    return { kind: "error", message: errorMessage(error) };
  }
  const problems = await checkForkSource(pipelineDef, source, args.startAt, context);
  if (problems.length > 0) {
    return {
      kind: "error",
      message:
        `--start-at: run ${source.snapshot.runId} cannot be forked at "${args.startAt}":\n` +
        problems.map((problem) => `  - ${problem}`).join("\n"),
    };
  }
  return { kind: "ok", source };
}

export type ApprovalOutcome =
  | { kind: "ok"; decision?: ApprovalDecision }
  | { kind: "done" }
  | { kind: "error"; message: string };

/**
 * Record the `--approve` decision against the already-loaded pipeline, which owns
 * the subject → artifact mapping. `--approve-only` never reaches this point:
 * `approvalCommand` records it before boot, without the worktree or the project lock.
 */
export async function applyApproval(
  args: RunnerArgs,
  pipelineDef: Pipeline,
  context: PipelineContext,
): Promise<ApprovalOutcome> {
  if (!args.approve) return { kind: "ok" };
  let recorded: RecordedApproval;
  try {
    const artifact = await resolveApprovableArtifact(pipelineDef, args.approve, context);
    recorded = await recordApproval(context, args.approve, artifact);
    log(describeRecordedApproval(recorded));
  } catch (error) {
    return { kind: "error", message: errorMessage(error) };
  }
  return resumeAfterDecision(recorded, "approval", pipelineDef, args, context);
}

/**
 * Record the `--reject` decision, then resume so the rework step replays with the
 * reason. `--reject-only` never reaches this point: `rejectionCommand` records it
 * before boot, without the worktree or the project lock.
 */
export async function applyRejection(
  args: RunnerArgs,
  pipelineDef: Pipeline,
  context: PipelineContext,
): Promise<ApprovalOutcome> {
  if (!args.reject) return { kind: "ok" };
  let recorded: RecordedApproval;
  try {
    recorded = await rejectSubject(pipelineDef, args.reject, args.reason ?? "", context);
    log(describeRecordedRejection(recorded));
  } catch (error) {
    return { kind: "error", message: errorMessage(error) };
  }
  return resumeAfterDecision(recorded, "rejection", pipelineDef, args, context);
}

function resumeAfterDecision(
  recorded: RecordedApproval,
  verb: "approval" | "rejection",
  pipelineDef: Pipeline,
  args: RunnerArgs,
  context: PipelineContext,
): ApprovalOutcome {
  // The same gate is often lifted from two places — the dashboard, an agent, a
  // terminal. Resolving a held run fails (`resolveRunSelection`), which for a repeated
  // approval is a false error: the decision is recorded and the holder resumes.
  const holder = args.fresh ? null : latestRunHolder(pipelineDef.name, args.ticket, context);
  if (holder) {
    log(`The run is already being resumed (pid ${holder}): ${verb} recorded, no second run started.`);
    return { kind: "done" };
  }
  // Only a decision this invocation wrote is journaled: a kept one was recorded,
  // and possibly consumed, by whoever wrote it.
  return { kind: "ok", ...(recorded.written ? { decision: recorded.decision } : {}) };
}

/**
 * Run every pre-run phase in order and report what the entry point must do next:
 * exit with a code, or execute the returned run.
 */
export async function startup(argv: string[]): Promise<StartupOutcome> {
  const parsed = parseArgs(argv);
  if (parsed.kind === "error") {
    log(parsed.message);
    return { kind: "exit", code: 1 };
  }
  const { args } = parsed;

  const commandCode = await runEarlyCommand(args);
  if (commandCode !== undefined) return { kind: "exit", code: commandCode };

  const argsError = checkRunArgs(args);
  if (argsError) {
    log(argsError);
    return { kind: "exit", code: 1 };
  }

  // Before boot: boot itself builds the context from `cwd`, so a drifted directory
  // must be caught while the message can still name the root to use.
  const cwdError = checkRunCwd(process.cwd());
  if (cwdError) {
    log(cwdError);
    return { kind: "exit", code: 1 };
  }

  const boot = await runBoot({
    args,
    cwd: process.cwd(),
    pipelinePath: args.pipelinePath,
    worktreeMode: false,
    composeRegistries: composeRunnerRegistries,
  });
  const { pipelinePath, worktreeMode, context } = boot;

  // Load the definition once: dispatch strategies and normal runs need the same
  // def.name for resume state. Only a child approval later rebuilds the definition
  // in the parent's context.
  const pipelineDef = await loadPipelineDefinition(pipelinePath, context);
  const stateStore = createRunStateStore({ context, pipeline: pipelineDef.name, ticket: args.ticket });

  const untilError = checkStepBounds(args, pipelineDef);
  if (untilError) {
    log(untilError);
    return { kind: "exit", code: 1 };
  }

  const fork = await checkFork(args, pipelineDef, context);
  if (fork.kind === "error") {
    log(fork.message);
    return { kind: "exit", code: 1 };
  }

  const approval = await applyApproval(args, pipelineDef, context);
  if (approval.kind === "error") {
    log(approval.message);
    return { kind: "exit", code: 1 };
  }
  if (approval.kind === "done") return { kind: "exit", code: 0 };
  const rejection = await applyRejection(args, pipelineDef, context);
  if (rejection.kind === "error") {
    log(rejection.message);
    return { kind: "exit", code: 1 };
  }
  if (rejection.kind === "done") return { kind: "exit", code: 0 };
  // The parser refuses --approve beside --reject, so at most one decision is set.
  const recordedDecision = approval.decision ?? rejection.decision;

  // Dispatch strategies (work-item loops, watch mode) run each ticket in
  // its own durable run directory for per-ticket drill-down.
  const strategy = selectDispatch(args, pipelineDef, context);
  if (strategy) {
    const code = await runDispatch(strategy, {
      pipelinePath,
      passthrough: args.passthrough,
      fresh: args.fresh,
      watch: args.watch,
      watchAutoClose: args.watchAutoClose,
      limit: args.limit,
      ctx: context,
      def: pipelineDef,
    });
    return { kind: "exit", code };
  }

  return {
    kind: "run",
    ready: {
      args,
      context,
      pipelineDef,
      pipelinePath,
      stateStore,
      worktreeMode,
      ...(fork.source ? { forkSource: fork.source } : {}),
      ...(recordedDecision ? { recordedDecision } : {}),
      ...(boot.enteredWorktree ? { enteredWorktree: boot.enteredWorktree } : {}),
    },
  };
}
