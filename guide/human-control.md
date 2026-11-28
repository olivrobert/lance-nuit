# Human control: work-item escalation and approvals

This guide covers the second escalation path: handing a work item to a human. It
is deliberately separate from technical retry escalation. A capacity escalation
changes an agent's effort/model for another attempt; a human escalation publishes
a note, moves the ticket out of automation, and stops or gates the run.

## Escalate a work item

The project DSL exposes `workItemEscalateStep` and the unified `humanReview`. A
declaration that publishes a note must be inside a `forEachWorkItem` pipeline so
the source queue is known:

```ts
import type { Dsl } from "@lance-nuit/dsl";

export default ({ pipeline, artifact, humanReview }: Dsl) => {
  const triage = artifact("triage.json", (raw) => {
    if (!raw || typeof raw !== "object") throw new Error("invalid triage");
    const value = raw as { verdict?: unknown; reason?: unknown };
    if (value.verdict !== "proceed" && value.verdict !== "review") {
      throw new Error("invalid verdict");
    }
    return { verdict: value.verdict, reason: String(value.reason ?? "") };
  });

  return pipeline("feature")
    .forEachWorkItem({
      queue: "featureTodo",
      do: [humanReview({
        id: "triage-review",
        artifact: triage,
        kind: "needs-decision",
        blocked: (value) => value.verdict === "review",
        approval: { subject: "triage" },
        note: (value) => ({
          headline: "🤖 Escalation — the feature needs a human decision.",
          fields: [
            { label: "Reason", value: value.reason },
            { label: "State", value: "no code written" },
            { label: "Action", value: "clarify the ticket, then rerun the pipeline" },
          ],
        }),
        reason: (value) => value.reason,
      })],
    })
    .build();
};
```

`humanReview` expands to a non-blocking escalation step followed by a stop gate.
The artifact is read once for admission and note construction. A missing or
invalid artifact, or a false `blocked`, skips the escalation. Otherwise the runner
publishes a structured note and calls `moveTo({ queue: "escalate", from })`, where
`from` is inferred from the loop's `queue`. The gate then stops the run cleanly.
When `approval` is present, the note displays `lancenuit run <ticket> --pipeline
feature --approve triage`; `feature` comes from `pipeline("feature")`, so renaming
the pipeline does not require changing the review declaration. That single command
records the decision and resumes the run — only the `approve` subcommand (which
forces `--approve-only`) writes the decision without running anything. A run
started with `--worktree` is offered the command with `--worktree`, to type from
the main clone: a resume without it would move the run out of its worktree.

### Approval by verdict

`approval: { subject }` offers the same subject for every blocking verdict. When
approving is the way out for some verdicts only, declare the subjects and let each
blocking value pick one, or none:

```ts
humanReview({
  id: "triage-review",
  artifact: triage, // { verdict: "proceed" | "missing-info" | "decision" | "split", reason }
  kind: "needs-decision",
  blocked: (value) => value.verdict !== "proceed",
  approval: {
    subjects: ["triage-info", "triage-decision"],
    // A split must become separate tickets: approving would keep one branch.
    subjectFor: (value) =>
      value.verdict === "missing-info" ? "triage-info"
      : value.verdict === "decision" ? "triage-decision"
      : undefined,
  },
  note: (value) => ({ headline: "🤖 Escalation — triage.", fields: [/* … */] }),
  reason: (value) => value.reason,
});
```

Every listed subject is declared on the pipeline, so the CLI resolves it without
running anything, and a listed subject cannot be declared a second time by another
review or `.approval()`. A verdict whose `subjectFor` returns `undefined` stops
with its reason only: no `--approve` hint in the stop reason, no `Approve` field
in the note, and no approve action on the dashboard, which offers **Rerun**
instead. A decision recorded under another subject does not lift it. Returning a
subject outside `subjects` is a pipeline bug and stops the gate with an error.

## Gate a child pipeline

Omit `note` to declare an exit point in a pipeline that owns no work item — a child
run started by `runPipeline` or `forEachPipeline` borrows its parent's ticket, and
escalation needs a source queue that only the parent has. `humanReview` then builds
the stop gate alone: no note is published, the child run stops, its parent reports
the failure, and `--approve <subject>` still lifts the block. The subject is
declared by the gate as usual, so `lancenuit approve <ticket> <subject> --pipeline
<child>` resolves the artifact without running anything.

Two consequences to keep in mind when a child gate carries an approval:

- Decisions live in the work item, not in the run: `<work-item>/decisions/`. A
  child run using its parent's ticket therefore SHARES that directory with its
  parent and with its sibling runs. Give the child gate its own subject; reusing
  the parent's would overwrite the parent's decision file.
- The approval is locked to the artifact's SHA-256, so a sibling run that rewrites
  the same artifact invalidates the decision and reopens the gate. That is what
  keeps one approval from covering the next child run.

Use `workItemEscalateStep` alone when the pipeline should perform the tracker move
without adding a stop gate. The simple `escalation` callback requires non-empty
`cause`, `state`, and `action`; `details` is an object of strings. The alternative
`note` callback returns a provider-neutral `{ headline, fields, footer? }`. The two
forms are mutually exclusive.

This is not an automatic retry or a provider fallback. Rerun the pipeline after the
human has answered or supplied the missing material. A clean stop keeps the
remaining steps pending, so that rerun resumes the same run: the gate is
re-evaluated and the steps completed before the stop are not replayed. The tracker gateway excludes
pipeline-generated comments from the next `ticket.md`, so the human's answer is the
input that changes the next run.

"Answer and rerun" therefore holds on a resume, not only on a fresh run: a step
that declares `input` is re-admitted when the run is resumed, and it replays as
soon as one of its declared inputs no longer matches the hash its stamp in
`artifacts/lock.json` recorded when it last succeeded; the steps that read what
it rewrites follow for the same reason. See [`dsl.md`](dsl.md#input-freshness).

The gate, the escalation and the branch abandonment `humanReview` builds
declare `rerunOnResume`. A completed gate therefore checks its approval again on
every resume: if the artifact changed after its approval, the run stops again.
Replaying the escalation is safe because its note's execution key deduplicates
it and the move is idempotent; replaying the abandonment is safe because, once
on the base branch, there is no branch left to delete. That declaration is also
what lets a pipeline contain them, since every step must declare what it reads
or delivers ([admission](dsl.md#admission-of-settled-steps)).

## Idempotence and tracker failures

An escalation's stable `id` is the `{ ticket, stepId }` idempotence key. Keep it
stable after the first run, and give distinct escalation effects distinct IDs. The
gateway recognizes the marker on a previously published note; moving labels/state
is also replay-safe operation by operation.

Work-item effects are intentionally `blocking(false)`: a tracker outage is recorded
as a warning in the step and run statistics while code execution can continue. The
note and move are both attempted, so a later rerun can complete whichever effect
failed. This warning behavior is different from a technical step failure.

The runner ships Jira (`acli`) and GitHub (`gh`) gateways. The pipeline uses
logical queues (`bugTodo`, `featureTodo`, `done`, `escalate`) and states (`todo`,
`inReview`); each adapter maps them to its provider vocabulary. There is no
silent fallback to another tracker.

## Hash-locked human approvals

### Declare and record an approval

An approval binds a human decision to one artifact:

```ts
const plan = textArtifact("plan.md", (value) => {
  if (value.trim() === "") throw new Error("empty plan");
  return value;
});

const delivery = pipeline("delivery").approval("plan", plan);
// Add the pipeline's approval gate after this declaration, then call `.build()`.
```

The CLI resolves the static subject-to-artifact declaration without executing the
pipeline:

```bash
lancenuit approve PROJ-28 plan --pipeline delivery
lancenuit run PROJ-28 --pipeline delivery
```

`lancenuit approve` validates the artifact with its descriptor, computes SHA-256,
and writes `decisions/plan.json`. Changing the artifact invalidates the decision;
the gate stops again. Subjects use only `A-Z`, `a-z`, digits, underscore, and `-`.
The subject must be declared by the selected pipeline, and approval always names
that pipeline with `--pipeline`. For a subject declared by an
[approval by verdict](#approval-by-verdict), `run --approve` and `lancenuit
approve` also read the artifact and refuse the subject unless the current
verdict blocks and offers it; nothing is written and no run starts.

### Approving the same gate twice

The same gate is often lifted from more than one place: the dashboard, an agent
driving the runner, a terminal. Approval is idempotent so that order does not
matter:

- Approving an artifact that a decision already covers keeps that decision, its
  author and date included, and says so instead of writing it again. An `applied`
  decision stays `applied`.
- `run --approve <subject>` on a run that another runner is already resuming
  records nothing new and starts no second run.
- `lancenuit inspect <ticket>` prints, for a stopped run, the state of the
  decision it waits on: `none recorded`, `current` (resume without `--approve`),
  `stale` (the artifact changed since), `rejected` (the rework has not run yet)
  or `reworked` (the rework rewrote the artifact; approve it or reject it
  again). The dashboard reads the same rule and shows the same words: once the
  approval is current it offers **Rerun** rather than another approval. A
  decision file whose `subject` is not the gate's own decides nothing, for the
  gate and for both views.

### Who approved

A decision records its author in `decidedBy`. It is `"human"` when nothing else
is known, and the value of `LANCENUIT_ACTOR` when the caller announces on whose
behalf it invokes the runner:

```bash
LANCENUIT_ACTOR="Olivier" lancenuit approve PROJ-28 plan --pipeline delivery
```

The name is bounded to 64 characters of letters, digits, spaces, dots, and
dashes; anything else is ignored and the decision falls back to `"human"`. The
name is a label, not a credential: it says who to ask about a decision, and it
grants nothing. Gates accept any non-empty author, so an approval signed by a
person opens the gate exactly like an anonymous one, and decision files written
before this field carried a name stay valid.

### Reject and rework

Approving is not the only answer to a gate. When the artifact is wrong but the
way to fix it is known, declare the step that produces it as the rework step and
let the human reject the artifact with a reason:

```ts
export default ({ pipeline, llmStep, humanReview, pendingRejection, textArtifact }: Dsl) => {
  const plan = textArtifact("plan.md");
  return pipeline("delivery")
    .add(
      llmStep({
        id: "write-plan",
        prompt: async (ctx) => {
          const rejection = await pendingRejection(ctx, "plan");
          return rejection
            ? `Rework plan.md. Round ${rejection.round} was rejected: ${rejection.reason}`
            : "Write plan.md for the ticket.";
        },
      }).output(plan),
      humanReview({
        id: "plan-review",
        artifact: plan,
        kind: "needs-decision",
        blocked: () => true,
        approval: { subject: "plan" },
        rework: { step: "write-plan", maxRounds: 3 },
        reason: () => "the plan needs a decision",
      }),
    )
    .build();
};
```

`rework` needs an approval subject. The step must be declared in the same
pipeline, run before the gate, and list the gated artifact among its outputs;
`.build()` refuses the pipeline otherwise.

```bash
lancenuit run PROJ-28 --pipeline delivery --reject plan --reason "split step 2"
lancenuit reject PROJ-28 plan --reason "split step 2" --pipeline delivery   # record only
```

The loop:

1. The rejection is written to `decisions/plan.json` as `rejected`, with the
   reason, the author, the artifact's SHA-256, and its round. `run --reject`
   journals it as `decision.recorded` and resumes the run.
2. On resume, the rework step replays while the rejection is pending, i.e. while
   the artifact is absent or still has the rejected bytes. It replays whatever its
   declared inputs say, and `pendingRejection(ctx, subject)` hands its prompt the
   reason and round. An author `when` still wins: a step it skips is not
   reworked. The rework erases the rejected artifact before its attempt, like
   any output, and writes a new stamp once it succeeds. Without a pending
   rejection, its stamp in the [freshness lock](dsl.md#input-freshness)
   decides, as for any other step: a rework step that already completed and
   whose inputs and outputs are unchanged is skipped with `up to date`.
3. The gate stops again on any rejected subject, whatever `blocked` says: with
   `the rework did not change the artifact rejected in round N` when the rework
   left it untouched, and with a request for a new decision once it changed. The
   human then approves the new artifact or rejects it again.

Rejecting the same bytes twice with the same reason changes nothing; another
reason replaces it in the same round. A rejection of new bytes opens the next
round, and the rejection after round `maxRounds` (3 by default) is refused: the
way out is then to approve, or to answer on the ticket. A subject whose gate
declares no rework cannot be rejected.

The loop needs no tracker: a gate without `note` works the same, and in a child
pipeline the rejection names the child, as an approval would (`lancenuit reject
<ticket> <subject> --reason <text> --pipeline <child>`), before the parent is
rerun. `lancenuit inspect` prints the pending rejection with its round and
reason, and the dashboard offers **Reject and rework** on a gate that declares a
rework, then **Rerun** while the rejection waits for the rework.

Project helpers can build richer gates that add an escalation note, branch
cleanup, or a resume command. Those policies use the same hash-locked decision
primitive; they do not change the distinction between human control and capacity
escalation. The package's current `default` pipeline declares no approval subject.

## Close a run finished by hand

When a ticket was finished outside lance-nuit, its last failed, stopped, or
aborted run keeps waiting for attention. Close it:

```bash
lancenuit close PROJ-28 --pipeline release
lancenuit reopen PROJ-28 --pipeline release   # undo
```

The dashboard offers the same action as **Mark as closed**, under **More
actions**, and **Reopen** on a closed item.

A closure is not a verdict. The snapshot keeps its `FAIL`, `STOPPED`, or
`ABORTED` status, so resume, stats, and history are unchanged. The command writes
the closure on the run's database row (`closed_*` columns), with the actor (`LANCENUIT_ACTOR`, as for an
approval) and the snapshot's `updatedAt`. The dashboard moves the item out of
**Needs you** into the section of the night its snapshot was last written in, with a
`CLOSED` tag.
The closure only applies to the snapshot it was taken on: once a later rerun or
approval writes the snapshot again, it no longer applies, and the item comes back
to **Needs you**. Passed and running runs cannot be closed. A run whose snapshot
still says `RUNNING` but whose runner died is closed like an aborted one: the
command reads the status the dashboard shows, which asks the run lock whether a
live process still holds the run.
