# DSL

## Create a project pipeline

A project pipeline lives in `.lance-nuit/pipelines/<name>.ts` and exports a factory.
The runner injects the authoring DSL at load time; context remains available in step
callbacks without a runtime import from the plugin.

A pipeline shared by MULTIPLE projects lives in `~/.lance-nuit/pipelines/<name>.ts`:
same DSL, same layout, resolved through the chain described above.

The `src/definition/project/dsl-types/install.ts` installer generates declarations in `<kit>/.lance-nuit-types/`
and an alias in `<kit>/tsconfig.json`. The runner thus installs a local types package named
`@lance-nuit/dsl`; the only `import type` below is used for completion and
typechecking, then disappears entirely at runtime.

To create a minimal pipeline and automatically install types and typecheck it:

```bash
lancenuit create quick-check --command "make test"           # → .lance-nuit/pipelines/
lancenuit create deploy --command "make deploy" --user       # → ~/.lance-nuit/pipelines/
```

The name must match `^[a-z][a-z0-9-]*$`. The target is `<kit>/pipelines/<name>.ts`,
and an existing file is never overwritten. If typechecking fails after creation,
the file is kept and the runner explicitly reports “created but typecheck failed”.

`--template <id>` renders a starting point other than the single shell step:
`bash` (default), `checked`, `agent`, `review`, and `work-item`. A template that
runs a project command requires `--command`; the others reject it. Run
`lancenuit help` for the current list, and read the rendered file: each one is a
commented, typechecked example of the capability it demonstrates.

```bash
lancenuit create audit --template review --command "make test"
lancenuit create triage --template work-item
```

Pipelines import their types from `@lance-nuit/dsl`. It is not an npm package:
it is a path alias that `lancenuit create` wires into the generated
`.lance-nuit/tsconfig.json`, pointing at declarations installed inside your
project. It exports types only; runtime values always come from the injected
factory argument (`Dsl`).

<!-- project-pipeline-example:start -->
```ts
import type { Dsl } from "@lance-nuit/dsl";

type Triage = {
  verdict: "proceed" | "review";
  reason: string;
};

function parseTriage(value: unknown): Triage {
  if (!value || typeof value !== "object") throw new Error("invalid triage");
  const raw = value as { verdict?: unknown; reason?: unknown };
  if (raw.verdict !== "proceed" && raw.verdict !== "review") {
    throw new Error("invalid triage verdict");
  }
  if (typeof raw.reason !== "string") throw new Error("missing triage reason");
  return { verdict: raw.verdict, reason: raw.reason };
}

export default (
  {
    pipeline,
    llmStep,
    artifact,
    promptFile,
    workItemEscalateStep,
  }: Dsl,
) => {
  const triage = artifact("triage.json", parseTriage);
  const triagePrompt = promptFile(
    "./prompts/triage.md",
    ["ticket", "artifactsDir"] as const,
  );

  return pipeline("project-feature")
    .desc("Triage a feature before development")
    .forEachWorkItem({
      queue: "featureTodo",
      scan: { limit: 3 },
      maxCostPerWorkItemUsd: 5,
      do: [
        llmStep({
          id: "triage",
          name: "Triage",
          backend: "claude",
          profile: "triage",
          command: (ctx) =>
            triagePrompt({
              ticket: ctx.ticket ?? "unknown",
              artifactsDir: ctx.paths.artifactsDir ?? "artifacts",
            }),
          output: [triage],
        }),
        workItemEscalateStep({
          id: "review-triage",
          artifact: triage,
          onlyIf: (value) => value.verdict === "review",
          escalation: (value) => ({
            cause: "the feature requires a human decision",
            details: { Reason: value.reason },
            state: "no code written",
            action: "decide on the ticket, then return it to the queue",
          }),
        }),
      ],
    })
    .build();
};
```
<!-- project-pipeline-example:end -->

The `.lance-nuit/pipelines/prompts/triage.md` prompt uses the declared placeholders:

```md
Analyze ticket {{ticket}} and write triage.json to {{artifactsDir}}.
```

Conventions for every new project pipeline:

- a factory receiving `Dsl`, never a runtime import from `@lance-nuit/dsl`;
- `llmStep({ backend: "claude" | "codex" | "opencode", ... })` for every new agent step;
- `when` for admission, `require` for the environment guard, and `output` for
  expected artifacts;
- `forEachWorkItem({ queue, scan, do })` to make repeated scope explicit;
- `promptFile()` for long prompts;
- `lancenuit typecheck` before the run.

## Work-item escalation in a project pipeline

This is the **human/work-item escalation** path: it publishes a structured note,
moves the ticket to the logical `escalate` queue, and (with
`humanReview`) stops the run until a human has supplied the missing
decision. It is unrelated to retry escalation, which changes an agent's effort
or model after a technical failure. See
[`human-control.md`](human-control.md) for the full workflow and
[`failures-retries-escalation.md`](failures-retries-escalation.md) for technical
retry escalation.

The injected DSL exposes `forEachWorkItem`, `workItemEscalateStep`, and the unified
`humanReview` helper. The loop
declares its logical queue with `queue`, independently of scan mode, so escalation
infers `from` automatically. A loop without an identifiable queue is rejected while
building the pipeline.

Minimal example:

```ts
import type { Dsl } from "@lance-nuit/dsl";

export default ({ pipeline, artifact, workItemEscalateStep }: Dsl) => {
  const triageArtifact = artifact("triage.json", (value) => value as { verdict: string });

  return pipeline("my-feature")
    .forEachWorkItem({
      queue: "featureTodo",
      do: [workItemEscalateStep({
        id: "escalate-triage",
        artifact: triageArtifact,
        escalation: () => ({
          cause: "ticket is not eligible",
          state: "no code written",
          action: "complete the specification",
        }),
      })],
    })
    .build();
};
```

Artifact-based example: `artifact` is validated and read once; the same typed value
is passed to `onlyIf` and `escalation`. A missing or invalid artifact, or a false
`onlyIf`, produces a skip.

```ts
export default ({ pipeline, artifact, workItemEscalateStep }: Dsl) => {
  const triageArtifact = artifact("triage.json", (value) => {
    if (!value || typeof value !== "object") throw new Error("invalid triage");
    return value as { verdict: "escalate" | "proceed"; reason: string };
  });

  return pipeline("my-feature")
    .forEachWorkItem({
      queue: "featureTodo",
      do: [workItemEscalateStep({
        id: "escalate-triage",
        artifact: triageArtifact,
        onlyIf: (triage) => triage.verdict === "escalate",
        escalation: (triage) => ({
          cause: "ticket is not eligible for auto-development",
          details: { Reason: triage.reason },
          state: "no code written",
          action: "complete the ticket specification",
        }),
      })],
    })
    .build();
};
```

The advanced `note` form directly supplies a `WorkItemNote` when the standard format
is not enough:

```ts
workItemEscalateStep({
  id: "escalate-custom",
  artifact: triageArtifact,
  note: (triage) => ({
    headline: "Specialized escalation",
    fields: [{ label: "Reason", value: triage.reason }],
    footer: "A human decision is required.",
  }),
});
```

`escalation` and `note` are mutually exclusive, and one is required. In the simple
form, `cause`, `state`, and `action` are required as well. Finally, `id` is the
`{ ticket, stepId }` idempotence key: it must remain stable after first use; distinct
escalations must have distinct IDs.

## Choose the agent backend

For every new project pipeline, set `backend` on `llmStep({...})`. The pipeline then
uses only the shared contract: prompt, JSON verdict, usage, cost, session, and
resume. `BackendFor<Profile>` rejects combinations absent from the installed project
configuration during typechecking.

```ts
import type { Dsl } from "@lance-nuit/dsl";

export default ({ pipeline, llmStep, textArtifact }: Dsl) =>
  pipeline("codex-implementation")
    .add(llmStep({
      id: "implement",
      name: "Implement",
      backend: "codex",
      profile: "coder",
      options: { sandbox: "workspace-write" },
      command: (ctx) =>
        `Implement the task, summarize it in ${ctx.paths.artifact("implementation.md")} ` +
        "and return the expected verdict",
      output: [textArtifact("implementation.md")],
    }))
    .build();
```

`backend` selects the provider directly and `options` carries only that provider's
technical options. There is no automatic fallback from one backend to another: if
the selected backend is unavailable or its profile policy is missing, validation or
execution fails. `withBackend(id, options)` is the low-level authoring escape hatch
for a backend already registered in the runner; registering a new provider also
requires a registry/backend implementation.

The Codex backend uses `codex exec --json` and reports JSONL events, tokens (`input`,
cache, output, reasoning), the thread, and tools. Its sandbox is explicitly
`read-only` by default; a step that modifies the worktree must request
`sandbox: "workspace-write"`. Profile axes are provider-specific:
`profiles.<role>.backends.codex` is the profile-level form that configures the
Codex model and effort. Step overrides and capability frontmatter can refine that
policy later. A missing policy for the selected backend is rejected before
execution.

The opencode backend uses `opencode run --format json` and reaches the whole
provider catalogue through one adapter, with cost reported per step by the
provider. It has no sandbox option: the runner picks a tool-restricted agent from
the step's role, and writes its own `opencode.json` rather than inheriting the
user's. Details in
[Agents, profiles, and backends](agents-profiles-backends.md#opencode-specifics).

## API reference

[`docs/DSL-API.md`](../docs/DSL-API.md) is generated from the TypeScript declarations
installed by `bun run docs:dsl`. It contains factory signatures, closed options, and
context types. The structural primitives are:

- `pipeline(name)` to assemble steps and work-item scope;
- `llmStep({ ... })`, `bashStep({ ... })`, and `actionStep({ ... })` for the three
  execution modes;
- `workItemEscalateStep`, `humanReview`, and `workItemDeliveryStep` for
  business transitions;
- `runPipeline({ id, name, pipeline, ticket?, when? })` for one child;
- `forEachPipeline({ id, name, items, pipeline, when?, afterEach?, afterAll? })`
  for a sequential child loop;
- `artifact(name, parser)` / `textArtifact(name, parser?)` for artifact descriptors,
  and `.approval(subject, artifact)` for approvable subjects;
- `source(name, { command })` for state outside the work item a step declares
  as `input`, and `source.ignoring(...stepIds)` for a consumer that does not
  count what those steps change — see [External sources](#external-sources);
- `onStale: "stop"` on a costly step that must stop rather than run again once
  its inputs changed — see [Input freshness](#input-freshness);
- `llmStep({ capture: { field: artifact | { artifact, schema } } })` to have the
  runner persist a field of the agent's verdict as an artifact — see
  [Captured outputs](#captured-outputs).
- `llmStep({ review: { ... } })` to have an agent step's outputs reviewed and
  fixed once — see [Review of an agent step](#review-of-an-agent-step).

The `--scan` capability is provided by `forEachWorkItem({ scan: { limit?, query? }, ... })`.
Declare the queue with `queue: "bugTodo" | "featureTodo"`. By default discovery
selects the tickets carrying the queue label in the todo state. `scan.query`
replaces that selection with a provider-native query the pipeline owns entirely
(for Jira a complete JQL, project clause included; for GitHub the `gh issue list
--search` syntax): the runner passes it verbatim and completes nothing, so any
filter the tracker understands — assignee, sprint, component — is available.
Delivery moves (`done`/`escalate` labels, review state) are unchanged. `dir` is optional and
falls back to `context.paths.artifactsDir` at execution time. `before` entries are
replayed for each ticket before loading it (capability preflight, for example).
Closed tickets are rejected by default; `load: { allowClosed: true, retries: 1 }`
explicitly allows them and/or retries a transiently failed read. A Jira ticket
without description is rejected too, since a pipeline that reads `ticket.md` as
its spec has nothing to work from; `load: { allowEmptyDescription: true }` lets
it through for a pipeline that only needs `ctx.ticket`, and writes `ticket.md`
with the title alone. A GitHub issue with an empty body is always accepted.

## Pipeline composition

`runPipeline` and `forEachPipeline` create orchestration nodes, never shell
commands. Each call has its own snapshot, `runId`, and events; the parent
snapshot keeps each child's link, status, and `accountedCostUsd`. A loop is
sequential, stops at the first failure, runs `afterEach` after the corresponding
child, and runs `afterAll` only when the entire loop succeeds.

These functions are DSL-injected helpers (`({ runPipeline, forEachPipeline }) => ...`)
and are used directly in `.add(...)` or `do`, without an initial entry point. Children
inherit the cwd/worktree already accepted by the parent and do not repeat the
top-level clean Git tree guard.

A pipeline name follows CLI resolution (project pipeline, then builtin). An
explicit path is resolved relative to the calling pipeline file. On resume, the
item list and children already linked to the node are reused: the runner resumes the
first incomplete call and credits only the cost difference since the last accounting.
`parentRunId`, `parentNodeId`, `rootRunId`, and `budgetScopeId` make this hierarchy
observable.

## Admission, environment, and failure

`when` composes admissions in declaration order; the first `skip`, `fail`, or `stop`
outcome ends admission. `require` is an environment guard evaluated next and before
any spawn. `output` is proof of completion, while `onFail` groups repair, retries,
and escalation in one editor-discoverable value.

Four admission forms are accepted individually or in a list:

| Form | Meaning |
|---|---|
| `when: predicate` | runs if true; otherwise `skip` — shorthand for `{ if: predicate }` |
| `when: { if: predicate, else? }` | runs if true; otherwise `skip` (default), `fail`, or `stop` |
| `when: { unless: predicate, else? }` | does NOT run if true — the predicate expresses the reason not to run |
| `when: { command, else? }` | same in Bash: non-zero exit means the `else` outcome |

`if` and `unless` are not redundant: a named predicate naturally expresses either
the entry condition (`hasRunStats`) or the exit reason (`refactorAlreadyApplied`).
Forcing it the other way creates a double negative that costs clarity on every read.

Admission is reevaluated on every resume, including for an already-attempted step,
except for `runPipeline`/`forEachPipeline` **that has already created a child**: its
composition decision is frozen by the snapshot, otherwise a resume could make an
already-declared call disappear. Other guards on the same step are replayed.
A step that its `when` skips on resume stays `done` ("already completed") only if
its last pass completed. A step whose last pass failed or was interrupted becomes
`skipped`: the spend of that pass stays counted, and its previous error is
dropped from the report and the dashboard.

### Admission of settled steps

The declared inputs and deliverables, through the work item's
[freshness lock](#input-freshness), not the status a previous invocation
recorded, decide what remains to do. The run record still holds what only the run
knows — spend, attempts, sessions, how each pass ended; see
[the run record and the deliverables](persistence.md#the-run-record-and-the-deliverables).

```ts
pipeline("ticket")
  .add(
    bashStep({ id: "context", name: "Context", command: "load-context", rerunOnResume: true }),
    bashStep({ id: "branch", name: "Branch", command: "create-branch", output: [branch] }),
    bashStep({ id: "spec", name: "Spec", command: "write-spec", input: [ticket], output: [spec] }),
    bashStep({ id: "publish", name: "Publish", command: "push-and-open-mr", input: [spec], output: [mrUrl] }),
  )
  .build();
```

The rules:

- **Every step declares what it reads or delivers.** A step with neither
  `input`, `output` nor `rerunOnResume` is rejected when the pipeline is built
  (and by `lancenuit lint`). Otherwise its side effects — a push, a tracker
  comment — would repeat on every invocation, since nothing would tell the
  runner they already happened. The error names every such step and the two
  ways out: declare the artifact the step produces, or a receipt of its side
  effect (the merge-request URL a push wrote, the id of a posted comment), as
  `output`; or declare `rerunOnResume: true` when replaying it is idempotent.
  `rerunOnResume` therefore means "safe to replay, nothing to deliver". The
  gate, the escalation and the branch abandonment of a
  [`humanReview`](human-control.md), `workItemEscalateStep`,
  `workItemDeliveryStep` and the `requireCapabilitiesStep` preflight declare
  it themselves. See [tracker steps replay](#tracker-steps-replay) for what
  that costs.
- **Re-admission.** On a resume, every settled step goes through admission
  again, `done` or `skipped`.
- **Admission.** `when` decides first, then a pending rejection of a
  [rework](human-control.md#reject-and-rework) step, then the declarations:
  - `input` or `output`: the step's stamp in the
    [freshness lock](#input-freshness) decides; it is skipped with `up to date`
    while the stamp still matches, and runs otherwise;
  - `rerunOnResume`: the step runs, and the lock is neither read nor written,
    even when it declares `output`.

  The [interruption guard](#interrupted-steps) still comes last.
- **New runs.** A run after a `PASS` applies the same rules, so relaunching a
  completed pipeline pays only for the `rerunOnResume` steps and for the
  steps whose stamp no longer matches. A step skipped this way is `skipped`
  in the new run, which also reaches an `--until` bound set on it.
- **Guarantees.** A pass that failed, was aborted or was interrupted leaves no stamp,
  so the step runs again (or asks first, if the runner died in it). A skipped
  step keeps the spend of its earlier passes in the run's totals and budget.
- **Composition nodes.** `runPipeline` and `forEachPipeline` nodes keep the
  authority of their status: they are neither re-admitted nor required to
  declare anything, and an output or a `rerunOnResume` they declare has no
  effect on that. A node that is a [rework](human-control.md#reject-and-rework)
  step still runs again while a rejection of its subject is pending. The step
  `forEachWorkItem` adds to read the ticket, which belongs to the runner, keeps
  the authority of its status too.
- **Selectors.** `--steps` and `--skip` hold for one invocation. A step they leave out is not run and the journal records
  `operator selection`: a `done` step stays `done`, a pending one becomes
  `skipped`, and one whose last pass failed, was aborted or was interrupted
  keeps that status, so the next invocation still meets the
  [interruption guard](#interrupted-steps) and reruns the failed pass. The run
  then stops with `needs-decision` instead of passing (a run holding an aborted
  step stays `ABORTED`), unless an `--until` bound or another stop ended it
  first. An unfinished pass never settles the
  step in any case: it left no [stamp](#input-freshness), whatever the status
  says. Nothing is persisted as an
  exclusion, and the next invocation admits those steps again, except the nodes
  and the work-item source step above, which keep the status the selection left
  them: `done`, or `skipped` for one that was pending (see
  [CLI options](cli-options.md)). An exclusion an older runner persisted in a
  snapshot is ignored: the step is a plain `skipped` step, admitted again.

#### Tracker steps replay

`workItemEscalateStep`, `workItemDeliveryStep` and the branch abandonment of a
`humanReview` are `rerunOnResume`: they run again on every resume, and on every
new run of a work item whose previous run passed. Each replay applies its
tracker move again — `escalate` for an escalation, `done` and `inReview` for a
delivery — and the abandonment restores the base branch again. The note is not
duplicated (its `{ ticket, stepId }` key deduplicates it), but a move a human
made in between is undone.

Inside a `humanReview`, the escalation and the abandonment run only while the
verdict still blocks and no approval matches it: they replay exactly when the
gate is about to stop anyway. Used on their own, these steps have no such
guard:

- `workItemEscalateStep` escalates again whenever its artifact still satisfies
  `onlyIf`. Declare an `input` that changes when the human acts on the step
  that writes the artifact — `ticket.md`, a `source` on the branch `HEAD` — so
  a returned work item is judged again instead of escalated with the old
  verdict ([`examples/nightly-tickets`](../examples/nightly-tickets/README.md)
  does this), and keep `onlyIf` as narrow as the verdict allows.
- `workItemDeliveryStep` has no condition: it moves the work item on every
  invocation that reaches it. Run its pipeline from the queue
  (`forEachWorkItem` with `--scan` only picks items still in it), not again by
  hand on a delivered item. When it must stay replay-proof, deliver from an
  `actionStep` instead: call `ctx.workItem.comment` and `ctx.workItem.moveTo`
  in `run`, write a receipt, and declare that receipt as its `output`, so a
  later invocation skips it.

### Interrupted steps

When the runner dies during an attempt (crash, OOM, `SIGKILL`, power loss), the
next invocation resumes the run with that step still owing work. Its side
effects — a push, a merge request, a tracker comment — may already have
happened, so the resumed run does not replay it silently: admission stops the
run as `STOPPED` (resumable) before the step runs again, naming the step and the
ways to authorize the replay. The check comes after `when`, freshness and
rework, so a step those guards now skip replays nothing and asks nothing. An
interrupted pass leaves no stamp, so the outputs it left never settle the step,
and the guard still asks before the replay.

The replay is authorized when any of these holds:

- the step declares `replayInterrupted: true` — its side effects are safe to
  repeat;
- the step declares `rerunOnResume: true`, which already declares it idempotent;
- the invocation carries `--replay-interrupted`, which covers this invocation
  and the runs it composes, and is never persisted: a replay that dies again
  asks again.

An authorized replay prints `↻ <step> — replaying after an interrupted attempt`,
and the final report marks the step `↻ replayed after interruption`. A step
interrupted by `SIGINT`/`SIGTERM` is closed `aborted` by the runner itself and
is not covered by this rule.

### Input freshness

`input` declares the artifacts a step reads, symmetrically to `output`, and the
[external sources](#external-sources) it depends on. It is the answer to "the
human answered on the ticket, rerun": the runner replays the steps whose sources
moved, and only those.

```ts
bashStep({
  id: "spec",
  name: "Spec",
  command: "write-spec",
  input: [ticket],
  output: [spec],
})
```

The rules:

- **The freshness lock.** When a pass of the step settles `done`, the runner
  writes the step's stamp in `artifacts/lock.json`: the SHA-256 of every input
  it declares and of every output it declares, captures included. There is one
  lock per work item, shared by every run and every pipeline of that work item;
  see [persistence](persistence.md#freshness-lock) for its format.
- **Stamped steps.** A step declaring `input` or `output` is stamped, unless it
  declares `rerunOnResume`, is a `runPipeline`/`forEachPipeline` node, or is the
  step `forEachWorkItem` adds to read the ticket, whatever that step declares.
  In a run without a ticket there is no lock: no step is stamped, so every step
  runs on every invocation. A step declaring `input`
  without `output` is accepted: its stamp records no output, and it is skipped
  while its inputs are unchanged. `rerunOnResume` together with `input` is a
  build error: the step would run on every invocation whatever its inputs say.
- **Decision.** At admission, a stamped step is skipped with `up to date`, at no
  cost, when it has a stamp and:
  - the stamp lists exactly the inputs and outputs the step declares now;
  - no declared source fails to read, now or when the stamp was written;
  - every input, artifact or source, hashes as recorded (an optional input absent then and
    still absent now is unchanged);
  - every declared output exists and hashes as recorded.

  Otherwise it runs. A skipped step that was `done` stays `done`; any other
  status becomes `skipped`. Adding or removing an input or an output therefore
  replays the step once, and an output edited by hand makes its producer run
  again and rewrite it. A repair that resumes the producer's session
  (`onFail: { resumeSession }`) and succeeds counts as a pass of the producer
  for its outputs: its captures, which the repair is asked for, are written
  first; then, when the producer has a stamp and its inputs have not moved,
  the output hashes in that stamp are updated, provided every output still
  exists and passes its parser; otherwise the producer runs again. A capture
  the repair did not return, or that its artifact refuses, is not written and
  leaves the stamp as it was: the restamp would vouch for the pre-repair
  artifact as the producer's fresh output.
- **Why it is stale.** The first of the rules above that the stamp fails, in
  that order, is the reason: `its declared inputs changed`, `its declared outputs changed`,
  `source "<name>" cannot be read`, `source "<name>" could not be read when it
  succeeded`, `input <key> changed since it succeeded`, `output <key> was
  modified since it succeeded` or `output <key> was removed since it succeeded`,
  where `<key>` is the lock key (`artifacts/plan.md`, `source:tree`). It is
  journaled as `step.stale` (`stepId`, `reason`) and printed as
  `↻ <step> — stale, running: <reason>` when the step runs.
- **`onStale: "stop"`.** A step whose stamp exists but no longer matches stops
  the run instead of running: `STOPPED`, stop kind `needs-decision`, detail
  `<step> is stale (<reason>): --start-at <step> to run it again`, nothing
  spawned, the stamp kept. Declare it on a costly step that must
  not be paid again unattended, such as an implementation whose ticket or plan
  moved. A step with no stamp yet runs, and so does the target of a
  `--start-at` fork or a step reworking a pending rejection. An unreadable
  source makes the stamp stale, so it stops too. The default, `"run"`, runs the
  step. `onStale` on a step that is not stamped (no `input` or `output`, or
  `rerunOnResume`) is a build error.
- **When the stamp changes.** The stamp is deleted before the first spawn of
  every pass, and written only once the pass settled `done`, after that status
  is saved. A pass that failed, was aborted, was interrupted or stopped leaves
  no stamp, so the step runs again on the next invocation, in this run or a new
  one (`--fresh` included), whatever its status. A runner that dies between the
  `done` and the stamp leaves the step to run once more. An admission refusal,
  a stop or an `up to date` skip leaves the stamp as it was.
- **What a stamp records.** Artifact inputs as admission read them, once per
  pass; sources and outputs as they are once the pass settled `done` (see
  [external sources](#external-sources)).
- **Outputs are erased.** Every declared output, captures and the
  [review](#review-of-an-agent-step) capture included, is erased before every
  `step` attempt, the first and each retry, and required after it. No output is
  revised in place.
- **One producer per artifact.** The build refuses an artifact in the `output`
  of two steps of a pipeline (captures, review captures and parallel members
  included), and an artifact in both the `input` and the `output` of one step:
  two producers would make each other stale in turn, and a step reading what it
  writes would never be up to date. To have an agent step's output reviewed and
  corrected, declare [`review`](#review-of-an-agent-step) on it.
- **Order.** `when` first, then a pending rejection, then the stamp.
- **Resume.** A `done` step declaring `input` or `output` is re-admitted, and so
  is a `skipped` one ([admission of settled steps](#admission-of-settled-steps)).
  A re-admitted step whose stamp matches costs nothing. The target of a
  [`--start-at` fork](usage.md#common-options) is the exception while it has
  never left `pending`: it runs even when its stamp matches, because the lock
  does not track the repository tree an operator fixed. It has no attempt to
  replay, so the interruption guard does not ask for it. So does a step
  whose last pass failed or was interrupted: that pass left no stamp. A pass
  the runner died in needs an authorization before it is replayed; see
  [Interrupted steps](#interrupted-steps). A run stopped by `--until` resumes
  the same way: the bound is never persisted, so the next invocation re-checks
  the settled steps as above and runs what follows it.
- **Absorbed failure.** A `blocking: false` pass whose failure was absorbed
  settles `done`. A step declaring no `output` is then stamped, marked
  `absorbed`, and skipped with `up to date` while its inputs are unchanged,
  even after a repair without replay (`replayAfterFix: false`). A step declaring
  an `output` gets no stamp: the bytes a failed attempt left behind are never
  vouched for, so the step runs again on every invocation. A failure absorbed
  at admission (preflight, throwing admission) is not a pass: it never touches
  the lock, and the step is examined again on every invocation.
- **Rework.** A step named as a gate's `rework` replays while a rejection of
  that gate is pending, whatever its stamp; without one, its stamp decides as
  above. See [human-control.md](human-control.md#reject-and-rework).
- **Upgrade.** The lock replaced the per-output records of
  `artifacts/.provenance/`, which are ignored: every stamped step of a work item
  in flight runs once after the upgrade
  ([persistence](persistence.md#freshness-lock)).

A step declaring `input` should drop any "skip when the deliverable exists" guard
of its own: `when` is evaluated first, so such a guard would refuse the step
before freshness is ever consulted.

Known limits: writes that no `output` declares are not tracked; a `PASS` run is
never resumed, so a new run starts with everything `pending` (freshness still
applies); a `PASS` child pipeline is not re-entered; a `when` with `stop`
re-evaluated on resume can stop on a step that already completed; the single
producer is not checked across pipelines, so a child pipeline that reuses a
step id or an output of its parent on the same work item makes them stale in
turn; and two live runs on one work item (two `--worktree` runs, for example)
clear and stamp each other's steps.

#### External sources

`source(name, { command })` declares state that lives outside the work item — the
repository tree, a lock file, a remote revision — so that a step's freshness
covers it. Its content is the stdout of a bash command:

```ts
const tree = source("tree", { command: 'git diff "$(git merge-base HEAD origin/main)" --binary' });
bashStep({ id: "implement", name: "Implement", command: "implement", input: [plan, tree], output: [impl] });
```

Choose a command that the pipeline's own work does not move. The diff of the
working tree against the base branch changes with the content of the code, not
with the commits that record it. `git rev-parse HEAD; git diff HEAD --binary`
looks equivalent but is a trap: when a later step (`commit`) commits what
`implement` wrote, `HEAD` moves, the stdout changes although the code did not,
and `implement` — an agent step — is stale and paid again on every rerun.

- **Fingerprint.** SHA-256 of the command's raw stdout bytes, before any
  decoding, so a diff of a non-UTF-8 file still fingerprints each edit apart;
  stderr is not part of it.
  It is recorded under `source:<name>` in the step's stamp, beside the
  `artifacts/<name>` keys, so a source never shares a fingerprint with an artifact
  of the same name. The rules above apply unchanged: a stdout that moved makes
  the stamp stale, and the step runs again with everything downstream of what
  it rewrites.
- **Execution.** The command runs in the pipeline's working directory (the
  repository root, or the worktree under `--worktree`), with the environment of a
  step: the runner's internal `RUNNER_*` variables are removed. It is bounded to
  30 s, like a `when` command. `command` may also be a function of the
  pipeline context. The runner reads a source at admission and again once the
  pass settled `done`, so the command must be safe to repeat.
- **Read after the pass.** The fingerprint recorded is the one the source
  gives once the pass settled `done`, not before it: a step that changes what it
  reads — an implementation editing the tree — is not stale because of its own
  change, only because of a later one. A change someone else makes during the
  pass is absorbed into the stamp. This does not cover a change made by a
  *later* step: see the command choice above.
- **Deterministic command.** A stdout that is empty or constant never makes the
  step stale; one that varies on every call (a timestamp, an unordered listing)
  makes it run every time. The stdout is held in memory whole, with no size
  bound.
- **Adding a source** to a step that already has a stamp replays it once: the
  stamp does not list the new input, so it is stale.
- **Failure.** A command that exits non-zero, times out, or resolves to an empty
  string makes the stamp stale, so the step runs. The reason is journaled as
  `step.source.unavailable` (`stepId`, `source`, `reason`) and printed once. The
  same event is journaled when the reading after the pass fails. A pass that
  settles while its source is unreadable is stamped with `null` for it, which is
  never up to date: the step runs again on the next invocation.
- **Read, never written.** A source in `output`, or two sources of the same name
  in one step's `input`, is a build error. `source.read(ctx)` returns the
  stdout, for an action step that needs the same bytes.
- **Untracked files.** `git diff HEAD` does not show them. A pipeline that must
  see new files marks them itself (`git add -N`), in a step or in the source's
  command; the runner never stages anything.

##### Ignoring the changes of a step

A later step may change a source on purpose without invalidating what an
earlier one did: a quality repair edits the tree, and a UI review of that tree
should not be paid again for it. The consumer declares the source with
`ignoring`:

```ts
const tree = source("tree", { command: TREE_COMMAND });
llmStep({ id: "ui-polish", input: [tree.ignoring("quality-recheck")], output: [polish], ... });
bashStep({ id: "quality-recheck", input: [tree], ... });
```

- **Same source.** `tree.ignoring(...)` has the same name, command and lock key
  (`source:tree`) as `tree`; calls accumulate.
- **Rule.** When an ignored step `R` settles `done`, each consumer that ignores
  it and has a stamp has its recorded `source:tree` moved to the tree as `R`
  left it, but only if that record equals the tree as `R` found it at its
  admission, both read. Otherwise the stamp is left alone: a change nobody
  ignores (a hand edit, another step) still makes the consumer stale. Nothing
  else in the consumer's stamp changes.
- **One write.** `R`'s own stamp and these moves are written together, in one
  update of `lock.json`.
- **`R` itself.** It may be stamped (`input: [tree]`) or `rerunOnResume`: its
  admission reads the ignored sources either way. A failure of `R` moves
  nothing; a failure absorbed by `blocking: false` settles `done`, so it does.
- **Build errors.** An ignored id that is not a step of the pipeline, a source
  ignoring the step that reads it, an ignored member of a parallel group (its
  siblings change the source during its pass), and `ignoring` in `output`. Steps of child
  pipelines are not visible: the rule holds within one pipeline.

### Failure handling and retry escalation

`onFail` selects a retry/fix policy: a plain rerun (`{ retries }`), a fresh-session
repair (`{ fix, retries }`), or a repair that resumes the session of an earlier
agent step (`{ fix, resumeSession: "<stepId>", retries }`). `onFail.escalate` is the **technical
capacity escalation** mechanism: after the configured retry threshold it can raise
effort, then change model; a wall-clock timeout can go directly to the model rung.
The ladder is sticky for that failure loop and never falls back to a weaker rung.
It does not move a ticket or ask a human to decide. See
[`failures-retries-escalation.md`](failures-retries-escalation.md).

For a fresh, isolated repair restricted to Claude's `Read` and `Edit` tools, use
the `mechanicalFix(prompt)` policy injected with the rest of the DSL. It selects
`fix` with two attempts, high-effort escalation, and the `coder` fix profile as
one coherent policy:

```ts
export default ({ pipeline, bashStep, mechanicalFix }: Dsl) =>
  pipeline("checked")
    .add(bashStep({
      id: "check",
      name: "Check",
      command: "npm test",
      rerunOnResume: true,
      onFail: mechanicalFix((ctx) => `Fix these errors:\n\n${ctx.errors}`),
    }))
    .build();
```

A `bashStep` has no backend of its own, so its repair runs on the default backend.
Add `fixBackend` to the policy to repair on another provider in a fresh session
(`onFail: { ...mechanicalFix(prompt), fixBackend: "codex" }`); see
[which backend repairs](failures-retries-escalation.md#which-backend-repairs).

Provider-specific options live in `options`. Nominal `model` and `effort` come from
`profiles.<role>.backends.<backend>` (or a project override), not from step options.
The JSON verdict (`success`, `reason?`) is implicit for every agent step.

A repair without replay (`onFail: { fix, retries: 1, replayAfterFix: false }`)
ends the step on its repair, unverified. It requires `blocking: false` and a
step without `output`: nothing would vouch for outputs the repair rewrote. To
have an agent step's outputs checked and corrected once, declare `review`
instead.

### Review of an agent step

`review` on an `llmStep` has its outputs reviewed by another agent once the
step succeeded, then corrected once in the session that produced them:

```ts
llmStep({
  id: "plan",
  name: "Plan",
  profile: "planner",
  backend: "claude",
  input: [triage],
  output: [plan],
  command: (ctx) => planPrompt(ctx),
  onFail: { retries: 1 },
  review: {
    profile: "reviewer",
    backend: "claude",
    retries: 1,
    command: (ctx) => auditPrompt(ctx),
    capture: { field: "audit", artifact: audit, schema: AUDIT_SCHEMA },
    fix: (audit) => (audit.defects.length ? `Fix these defects:\n${audit.defects.join("\n")}` : undefined),
  },
})
```

Once the step's own attempts succeeded, `onFail` included:

1. **Review.** A `review` attempt runs `command` in a fresh session, on
   `review.backend` and `review.profile` (with `options`), and returns
   `capture.field` with its verdict; the runner writes it to `capture.artifact`.
   A failed attempt, a refused capture or `success: false` is rerun
   `review.retries` times (default `0`), then the step fails.
2. **Fix.** `fix(review, ctx)` receives the captured review and returns the
   prompt of the fix, or `undefined` for none. A prompt runs exactly one `fix`
   attempt resuming the step's own session, whatever its size, with
   `fixProfile` (default: the step's profile); the session it forks becomes the
   step's session, so a later `resumeSession` sees the fix. Every output of the
   step must still pass `require` afterwards. There is no second review and no
   replay of the command; a fix that fails fails the step. The fix always
   resumes the producing session: when that session can no longer be resumed
   (its session file is gone), the step fails, with no fallback to a fresh
   session.
3. **Done.** The step settles `done` and gets one [stamp](#input-freshness),
   covering its outputs and the review capture.

The review capture joins the step's `output`: it is erased with the other
outputs before each `step` attempt, required only after the review, and has one
producer like any output. A failure or an interruption in any phase leaves no
stamp, so the next invocation replays the whole step from its command. Review
and fix attempts are attempts of the step (`kind: "review"` and `"fix"`),
charged to it and to the run, and pass the same cost gate as a retry; see
[budgets](budgets-timeouts.md). The review session is kept on its attempt
only.

The build refuses `review` on a step that is not an `llmStep`, with
`blocking: false`, on a step whose backend cannot resume a session (the
review's own backend is never resumed), and with a capture field among the
verdict's own (`success`, `reason`, `blocked`).

## Public surface

A project pipeline is always a default-exported factory. It receives the injected DSL
and execution context, then builds its object at load time:

```ts
import type { Dsl } from "@lance-nuit/dsl";

export default ({ pipeline, llmStep, textArtifact }: Dsl) =>
  pipeline("project")
    .add(llmStep({
      id: "review",
      name: "Review",
      backend: "claude",
      profile: "reviewer",
      command: (ctx) => `review ${ctx.ticket ?? "?"} into ${ctx.paths.artifact("review.md")}`,
      output: [textArtifact("review.md")],
    }))
    .build();
```

At load time, read only `cwd` and `config` from the context; ticket-specific data
belongs in step callbacks, which run per ticket.

The loader does not accept a directly-built object or a named pipeline export.
Built-in agent steps use `llmStep({ backend, ... })`, and admission uses `when`.

## Input conditions and artifacts

`artifact(name, parser)` binds an artifact's identity and validation once. Its
descriptor exposes `read(ctx)`, `require(ctx)`, `write(ctx, value)`, `remove(ctx)`,
and `validate(raw)`, and is used directly by `output` and `requireArtifact()`.

`validate(raw)` judges the file's **bytes** rather than an already-parsed value and
returns the typed value. This lets an external mechanism—the human approval below—
bind a decision to the exact approved content without duplicating artifact shape.

`textArtifact(name, parser?)` covers non-JSON artifacts, such as an agent-written
Markdown proposal. The parser receives bytes as-is; by default it returns them
unchanged, with “non-empty” as the only useful rule, already enforced upstream.
`write()` does not re-encode them: read bytes are exactly the bytes written.

`write()` validates the value with **the descriptor's parser** before writing: an
artifact its own read would reject fails here, not three steps later. This makes the
deterministic guard expressible—an `actionStep` reads an agent verdict, normalizes it,
and republishes it.

### Captured outputs

`output` alone asks the agent to **write the file itself**. That is the right tool for
a large document a skill produces with its own tools (`spec.md`, `plan.md`), and the
wrong one for a short value: each backend writes files its own way (Codex reaches
for `apply_patch` and fails on a one-line file), and a toolless role — `extractor`
on opencode — cannot write at all. `capture` inverts the contract: the agent
**returns** the value in its verdict object, and the runner writes the artifact.

```ts
const commitMessage = textArtifact("commit-message.md");
const branch = artifact("branch.json", parseBranch);

llmStep({
  id: "commit-message",
  name: "Commit message",
  profile: "extractor",
  backend: "codex",
  command: (ctx) => `Write a conventional commit message for ${ctx.ticket}`,
  // Short form: a text artifact, the field is a string.
  capture: { commit: commitMessage },
});

llmStep({
  id: "branch-name",
  name: "Branch name",
  profile: "extractor",
  backend: "claude",
  command: "Propose a branch name",
  // Long form: any artifact, with the JSON schema of the field. Mandatory for a
  // JSON artifact; the schema must be strict-mode compatible (see below).
  capture: {
    branch: {
      artifact: branch,
      schema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
});
```

The rules, all checked when the step is built:

- `capture` exists on `llmStep` only: a bash or action step has no structured
  output to read from. A raw definition that carries `captures` on another runner
  is rejected by validation.
- Field names are the keys of the verdict object. `success`, `reason`, and `blocked`
  are the verdict's own and are refused, as are a field or an artifact captured
  twice. Validation repeats these checks on a raw definition, which bypasses the
  builder: a capture named `success` would otherwise overwrite the verdict's own
  field in the schema sent to the provider.
- Every captured artifact joins `output` (once, if it is already listed), so it
  inherits everything an output has: erased before the spawn, proven by `require`
  after it, hashed in the step's [stamp](#input-freshness), and listed in the
  `OUTPUTS` column of `lancenuit lint-pipeline`.
- The short form is reserved to `textArtifact`. A JSON `artifact` needs the long
  form with a `schema`, and that schema must be **strict-mode compatible**: on every
  object node, `required` lists exactly the declared `properties` and
  `additionalProperties` is `false`. The providers' structured-output modes reject
  anything else with a 400 at spawn time, which is why the DSL refuses it at build
  time instead. Express optionality with a `null` union (`type: ["string", "null"]`),
  never by omitting a name from `required`. The schema is limited to `type`,
  `properties`, `required`, `additionalProperties`, `items`, `enum`, and
  `description`: combinators (`anyOf`, `oneOf`, `allOf`, `not`, `if`/`then`/`else`),
  references (`$ref`, `$defs`, `definitions`), and `patternProperties` are refused,
  because the DSL cannot check what they hide and would let the 400 through.

At run time, once the attempt succeeds and before `require` verifies the outputs,
the runner reads each field from the verdict object and calls `artifact.write(ctx,
value)`. The artifact's own parser therefore validates the value, exactly as an
`actionStep` guard would. A field that is absent or `null`, a non-string value for
the short form, or a value the parser refuses fails the attempt with an explicit
reason (`capture "commit": absent from the agent's structured output`), the same
way a missing `require` does — the fix policy of the step then applies. Every
capture is validated before any is written: when one is refused, none lands on
disk, so a fix pass (which erases no output) never sees an artifact left by the
failed attempt. The refused object itself is appended to the attempt's step log
under a `--- capture refused: <reason> ---` separator: the structured output
travels through a tool call the live log never shows, so this entry is its only
trace.

A refusal is also the one failure the runner answers on its own. Because the
schema cannot carry a constraint between two fields, an invariant such as "a high
risk requires a test policy" can only live in the artifact's parser — and the
pipeline cannot ask the agent to correct it, since `onFail` may not resume the
step's own session. The runner therefore asks the same session once for a
corrected object; see
[Re-ask after a refused capture](failures-retries-escalation.md#re-ask-after-a-refused-capture).

How the field reaches the agent depends on the backend, the runner hides the
difference:

| Backend  | Channel                                                                   |
|----------|---------------------------------------------------------------------------|
| codex    | Added to the `--output-schema` file, next to `success`/`reason`/`blocked` |
| claude   | Added to `--json-schema`; in `RUNNER_VERDICT_MODE=text`, named in the text instruction |
| opencode | Named, with its schema, in the prompt-injected verdict instruction, and read back from the ```` ```json:verdict ```` block |

A repair resuming the step's session (`onFail: { resumeSession }` on a later
step) is asked for the same fields and rewrites the captured artifacts from its
answer before the step is restamped; see
[Resume an earlier step's session](failures-retries-escalation.md#resume-an-earlier-steps-session).

Without `capture`, the verdict schema and instruction are exactly what they always
were. Both modes coexist on one step: a skill can write `spec.md` through `output`
while the same step captures a one-line summary through `capture`.

`when` handles admission for a step written with its factory. Helpers retain their
specific use: `requireArtifact(descriptor, skip() | fail() | stop())` as a `when`
value, and `skipIf`, `failIf`, `stopIf`, `skipUnless`, `failUnless`, `stopUnless`,
`skipUnlessCommand`, `failUnlessCommand`, and `stopUnlessCommand` to condition an
already-built step. Conditions are ordinary DSL values and work equally with
`bashStep`, `llmStep`, and `actionStep`.

```ts
const triage = artifact("triage.json", parseTriageArtifact);

const producer = llmStep({
  id: "triage",
  name: "Triage",
  profile: "triage",
  backend: "claude",
  command: "produce triage.json",
  output: [triage],
});
const consumerAdmission = requireArtifact(triage, fail());
const value = await triage.require(ctx);

// Deterministic guard: normalize and republish an agent verdict.
actionStep({
  id: "triage-guard",
  name: "Triage guard",
  describe: "normalize triage.json",
  when: consumerAdmission,
  run: async (ctx) => {
    const guarded = applyGuard(await triage.require(ctx));
    await triage.write(ctx, guarded);
    return `verdict=${guarded.verdict}`;
  },
});

// An async command reads the artifact instead of parsing it again in the shell.
bashStep({
  id: "replay",
  name: "Replay the red test",
  command: async (ctx) => `npm test -- ${(await redtest.require(ctx)).testFile}`,
});
```

### Human approvals

A pipeline can require a human to review an artifact before continuing. Declare the
approval subject on the builder with the artifact it commits to:

```ts
const budget = artifact("budget.json", parseBudget);

export default ({ pipeline, actionStep }: Dsl) =>
  pipeline("budgeted")
    .approval("budget", budget)
    .add(/* … */)
    .build();
```

The human approves with `lancenuit approve <ticket> budget --pipeline budgeted`. The
runner validates `budget.json` **with the descriptor's parser**, computes its SHA-256,
and writes `decisions/budget.json`. Modifying the artifact afterward expires the
decision: the hash no longer matches and the gate closes again.

The subject is a free-form string (charset `[^\\w-]`, it becomes a filename). There is
no closed list: `review`, `assumptions`, and `refactoring` are declared exactly
like any other project subject.

`.approval()` declares **what is approvable through this pipeline**, not where the gate
lives. The two are intentionally separate:

- the CLI must resolve the `subject → artifact` mapping **without executing** the
  pipeline, so the declaration must be static;
- the gate retains its escalation messages, which a generic helper could not produce
  (child-work-item count, proposal path, ...).

Read the gate with the injected `decisionMatchesArtifact(ctx, subject, artifact)`
and `reject` helpers, typically in a `when` that `stop`s while the decision is
missing:

```ts
actionStep({
  id: "budget-gate",
  name: "Wait for budget approval",
  describe: "budget approval gate",
  when: {
    if: async (ctx) => await decisionMatchesArtifact(ctx, "budget", budget)
      ? true
      : reject(`pending: lancenuit approve ${ctx.ticket} budget --pipeline budgeted`),
    else: "stop",
  },
  run: async () => "budget approved",
});
```

Two safeguards run while loading the pipeline, not during a run: a subject outside
the charset and one subject declared on two different artifacts.

A subject not declared by the target pipeline is rejected with the list of declared
subjects. Consequently, `--approve` requires `--pipeline`: the pipeline declaration
owns the mapping and must be loadable for approval to succeed.

### Profile, capability frontmatter, and attribution

Every agent step carries a profile. It is the deterministic nominal policy and the
cost-attribution key. A capability's frontmatter may impose provider axes such as
`model` or `effort`; when it does, that capability wins for the imposed axis and a
step escalation cannot override it. Leave an axis out of frontmatter when the
pipeline must vary it during retries:

```ts
llmStep({
  id: "implement",
  name: "Implement plan",
  backend: "claude",
  profile: "coder",
  command: "implement the plan",
  onFail: {
    fix: (ctx) => `fix: ${ctx.errors}`,
    retries: 4,
    escalate: { model: "opus[1m]", after: 2 },
  },
});
```

Nominal model and effort are never configured at the use site: they belong to the
profile's provider-specific policy. `bareStep` (where provided by a capability) is
an environment preset, orthogonal to the role. Profiles are not a provider
fallback map: the selected backend must have an explicit policy.

The verdict is read from `result.structured_output`. It falls back to the old
block ```` ```json:verdict ```` in the text when absent, so skills that still write it
remain valid. `RUNNER_VERDICT_MODE=text` switches entirely to the old path (an
instruction in the prompt), useful when the installed `claude` does not know
`--json-schema`.

Its shape is `{"success": true|false, "reason": "...", "blocked": true|false}`.
`success` is required, `reason` is free prose, and `blocked` says the step hit an
obstacle outside the code, so the run stops instead of attempting a repair that
cannot work. A `reason` starting with `BLOCKED:` says the same thing in prose
and is accepted too — see
[failures, retries, escalation](failures-retries-escalation.md).

A step with [`capture`](#captured-outputs) extends that object with one key per
captured field (`{"success": true, "reason": "...", "blocked": null, "commit": "feat: ..."}`).
The schema the runner sends keeps the strict-mode invariant whatever is added:
`required` is derived from `properties`, and `additionalProperties` stays `false`.
The verdict itself is still read from `success`/`reason`/`blocked` alone; the extra
keys are read once, by the runner, to write the artifacts.

## `PipelineContext` and `FixContext`

`PipelineContext` is passed to `command` functions, admissions, and actions;
`FixContext` extends it and is passed to `onFail.fix` functions.

**The field list lives in [`docs/DSL-API.md`](../docs/DSL-API.md), the “Context”
section—not here.** This guide used to carry a partial copy, which is worse than no
table: it looks exhaustive and makes readers conclude that an omitted field does not
exist. The least obvious entry points are:

- `ctx.config` — normalized project configuration, `sensitivePaths`,
  `usTokenBudget`, ... (the “Configuration readable from context” section);
- `ctx.paths.artifactsDir` — where `ticket.md` and business artifacts land, and
  `ctx.paths.artifact(name)` to resolve one;
- `ctx.artifacts` — logical access to ticket or child-work-item artifacts;
- `ctx.workItem` — tracker gateway (lazy resolution).

For a complete example, see
[`examples/builtin-reviews`](../examples/builtin-reviews/README.md), which shows
a full set of review entries authored as regular TypeScript steps.
