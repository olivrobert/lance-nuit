# Architecture

This guide explains how a run moves through the standalone runner. The code is
organized around the same boundaries: boot, dispatch, steps, backends, and state.

## 1. The execution layers

```text
pipeline <verb> <ticket>
        |
        v
runner.ts
  parse CLI -> commands -> boot -> load definition -> dispatch decision
        |
        +--> dispatch strategy
        |      scan a work-item source, spawn one child run per item, aggregate
        |
        v
step loop
  admission -> environment guard -> attempt -> verdict -> failure policy
        |
        +--> bash runner       shell command
        +--> agent registry    Claude, Codex, or another registered backend
        +--> function runner   in-process TypeScript action
        +--> pipeline runner   nested pipeline
        |
        v
runs database (snapshot, journal, history) + feed and attempt logs
        |
        v
console report, resumable outcome, token and cost projection
```

The wrapper is intentionally thin. Run commands select a pipeline name, while
diagnostic verbs map to runner flags; `runner.ts` owns ordering, persistence,
supervision, and reporting.

Bun is the runtime end to end. `bin/lancenuit` starts `runner.ts` with the `bun`
it found on the `PATH`, which loads the TypeScript entry point with no
transpilation loader, and every process the runner relaunches — a child run, the
live-feed formatter — reuses `process.execPath`. The runtime therefore never has
to be carried down through the environment. Node.js runs development tools and
npm consumer verification; see [CONTRIBUTING.md](../CONTRIBUTING.md).

## 2. Repository layout

The application has one public extension boundary:

```text
lance-nuit/contracts       stable ports and registries
          ^
          |
lance-nuit      one application under src/
  ├── runner engine
  ├── DSL
  └── built-in integrations
```

Internal integrations depend on core contracts, but they are not separately
published packages. See [core contract and extensions](packages-and-extensions.md)
for third-party adapters.

Everything under `src/` belongs to exactly one context: one folder per question
the code answers. Each context declares the contexts it may import, and each is a
`context-<name>-direction` rule. Cycles are forbidden everywhere.

| Context | Question it answers | Holds | May import |
| --- | --- | --- | --- |
| `entry` | What does the operator ask for, and how is everything assembled? | `src/runner.ts` (process entry point), `composition/` (composition root), `cli/`, `commands/`, `boot/`, `output/` (console reports, live feed, watchers), `env/` (worktrees, git guard, run lock, Docker stack) | everything |
| `dashboard` | What does the human read? | `ui/`, `read-model/`, `home/` | `run`, `work-items`, `definition`, `shared` |
| `execution` | Which step runs, and what happens with its outcome? | `step/` (attempts, retries, fixes, escalation), `dispatch/`, step runners, report extraction, the abort scope, the `RunOutput` port | `definition`, `run`, `work-items`, `shared` |
| `agents` | How do we talk to each agent CLI? | the backend registry and the built-in backends | `shared` |
| `definition` | What is a pipeline, and is it valid? | `dsl/` and `dsl.ts` (authoring primitives, internal authoring surface), `project/` (public DSL and project typechecking), `builtin-steps/`, `builtins/`, `validation/`, `materialize/` (model/effort written after validation), `extractors/`, `pipeline/` (context assembly and definition loading) | `work-items`, `shared` |
| `run` | What happened during a run, and what did it cost? | `record/` (snapshot, journal, attempt logs, transitions, cost ledger and budget), `stats/` (the cross-run history), the persisted shapes and storage ports | `definition`, `shared` |
| `work-items` | Which ticket, which artifacts, which of them are up to date? | `store/` (artifacts, human decisions and the freshness lock kept beside a ticket), `providers/` (tracker adapters) | `shared` |
| `shared` | Primitives and the language every context shares | `src/contracts/` (the published extension contracts), `lib/`, `language/`, `env/`, `process/`, `runtime/` | no other context |

`execution` never imports `agents`: it reaches the backends through the registry
of `contracts/backends`, and `entry` wires them in. The allowed directions form
no cycle.

`src/contracts/` stays at the root of `src/` although it belongs to `shared`: it
is the published surface, `lance-nuit/contracts`, and its path is part of the
package layout.

A context has no internal layers: no `domain/`, `application/` or
`infrastructure/`. Nothing therefore enforces that the business rules of a context
stay free of I/O; a facade bounds what a context exposes, not what it does.

`shared` is a closed list. `CONTEXTS` in `scripts/layers.cjs` names its files one
by one, apart from `contracts/` and `lib/`, because the base every context imports
is where a coupling hides best: `bun run deps:check` fails on a new file there
until it is named. Its inside is ordered by levels, the only ones left, and a level
may import only from its own level or below:

| Level | Folder | May import |
| --- | --- | --- |
| L0 `lib` | `src/shared/lib/` — runner utilities | `node:` built-ins only |
| L1 `contracts` | `src/contracts/` — public extension contracts only | L0. Types and pure functions; no `node:fs`, no `process.*`, no `zod` |
| L2 `language` | `src/shared/language/` — data shapes and ports | up to L1, no I/O |
| L3 `infra` | `src/shared/env/` (config, paths, locks, capabilities), `src/shared/process/` (process execution and supervision), `src/shared/runtime/` (context, logging, events, the `LiveFeed` port) | up to L2 |

`bun run deps:check` is the authority, not these tables: it validates
`.dependency-cruiser.cjs` against the tree, proves that every file under `src/`
is claimed by exactly one context, and compares the remaining violations to
`.dependency-cruiser-known-violations.json`. That file is not a debt record any
more; it holds only edges someone argued for, each with a `why` and a review
date. A new import against a direction or a new cycle fails the lint; a listed edge
that no longer exists fails it too.

The same check also groups the graph by folder — one node per folder directly
under a context, plus one per file directly under a context or under `src/`, so
`src/definition/dsl.ts` and `src/definition/dsl/` stay apart — and reports every
edge caught in a cycle of that grouped graph. Two folders lock each other as soon
as one file of each imports a file of the other, which the file-level
`no-circular` rule never sees. Between contexts a cycle already breaks a direction;
this is what still sees one inside a context. Those edges are listed in
`.dependency-cruiser-known-folder-cycles.json`, under the same rules as the file
baseline plus a `removedBy` naming the cut meant to retire the entry. That baseline
is empty, and `bun run deps:check` defends the state by failing on the first cyclic
folder edge it finds.

### Facades

Direction says which contexts may be imported, not how much of them. So each context
has one door: from another context, only its `index.ts` may be imported, and it holds
named re-exports and nothing else.

| Context | Facade | Note |
| --- | --- | --- |
| `agents` | `index.ts` | Exposes the default registry only, which is composition: `entry` alone may import it. |
| `dashboard` | `index.ts` | |
| `definition` | `index.ts` | `src/definition/dsl.ts` stays out: `root-dsl-barrel` limits who imports it. |
| `execution` | `index.ts` | |
| `run` | `index.ts` | |
| `work-items` | `index.ts`, `composition.ts` | `composition.ts` exposes the adapter registry, for `entry` alone: in `index.ts`, every context could reach it. |

`entry` has no facade because nothing imports it, and `shared` has none because it
is imported file by file. Three things hold the rule. `FACADES` in
`scripts/layers.cjs` yields a `module-<context>-entry-only` rule, with no baseline,
and a `context-<context>-no-own-facade` rule, because a file importing the facade of
its own context would be a cycle through it. `tests/deps/facades.test.ts` fails on a
facade holding anything but re-exports, and on a name with no caller outside the
context: an unused name is a door left open for the next import.

Tests are not cruised: they import the files they exercise directly. One import
escapes the graph on purpose: `src/execution/report-extraction.ts` loads an extractor
by a computed path, the name having been validated against the extractor registry
when the definition loaded.

### Modules

Facades bound a context; modules do the same inside one. A module is a folder with
a single entry file; from outside the folder, only that entry may be imported, while
the files inside import each other freely.

| Module | Entry | Owns |
| --- | --- | --- |
| `src/run/record/` | `index.ts` | A run: its snapshot and journal (rows of the runs database), closure, lock, attempt logs and live feed; the meaning of a run status; every write to a run (transitions, named writes, opening and restoring); the cost ledger, budget and cost gate. Outside it a run is a read-only `RunView` (§7). |
| `src/run/stats/` | `index.ts` | The cross-run history, read from the `runs` table of the runs database by the one reader `lancenuit stats` and the dashboard share; the git branch and commit stamped on a finished run's row; the parser of the former `pipeline-history/runs.jsonl` its import reads. |
| `src/work-items/store/` | `index.ts` | What the runner keeps beside a ticket, outside any run: artifacts, the human decisions bound to them and the gate status they give, the freshness lock (`artifacts/lock.json`), and the work-item layout. |
| `src/work-items/providers/` | `registry.ts` | The tracker adapters (Jira, GitHub, …) behind the work-item contract. |
| `src/execution/step/` | `step-loop.ts` | Loading the definition and selection a run opens with; executing a step: admission, attempts, retries, verdicts, repairs, composed children. |
| `src/definition/extractors/` | `registry.ts` | Error extractors and the table that registers them by name. |
| `src/dashboard/read-model/` | `index.ts` | The dashboard's read model: a read-only view over runs, work items and history. |
| `src/dashboard/home/` | `index.ts` | The dashboard's own files under `~/.lance-nuit/ui/`. |
| `src/dashboard/ui/` | `index.ts` | The dashboard server and its browser bundle. |

`scripts/layers.cjs` declares them in `MODULES`, facades included.
`.dependency-cruiser.cjs` turns each one into a `module-<name>-entry-only` rule,
and `bun run deps:check` also fails when a declared entry no longer exists.
Test files are not cruised, so a test may still reach a module's internals.

These rules have no baseline. A module is declared in the same change that routes
every outside import through its entry, so a deep import is never recorded as
debt: it is fixed, or the module is not declared yet. `deps:check` enforces it: it
refuses a baseline entry naming a `module-<name>-entry-only` rule, and
`--write-baseline` refuses to run while such a violation remains. Narrowing what an entry
exports is then enough to make the corresponding use impossible outside the
module, without any further rule.

### The composition root

`src/entry/composition/` is the only composition root. `entry/composition/registries.ts` holds the one
function that composes the provider registries, `composeRunnerRegistries`: the
built-in providers extended with the extension manifest the project
configuration names. The entry point hands that function to boot and to every
command that runs outside a pipeline, such as approval-only and lint; neither
names a built-in provider. Nothing in the execution or state layers reaches back
for a default registry or chooses a built-in backend:

- **registries** — `composeRunnerRegistries` (typed `ComposeRegistries` in
  `entry/boot/extensions.ts`, which owns loading the manifest) is the single
  composition. The built-in provider lists live in `agents/default-registry.ts`
  and `work-items/providers/registry.ts`. Boot calls it once cwd is final, with the
  configuration it froze; a command that loads a pipeline calls it with its own
  project's configuration, so `--lint-pipeline`, `--lint-config` and
  `--approve-only` resolve exactly the backends and providers a run would. The
  commands that only read run files (`--inspect`, `--logs`, `--clean`, `--close`,
  `--reopen`) compose nothing: they never import the manifest, so a manifest that
  cannot load does not keep them from explaining or closing the run it broke.
  Everything downstream reads the registries from the pipeline context
  (`agentBackendRegistryOf`, `workItemRegistryOf`). A context without a registry
  fails loudly at the first agent step rather than falling back.
- **`RunOutput`** — the interface and the composite live in `src/execution/run-output.ts`, the
  console and live-feed implementations in `src/entry/output/`. The step loop takes one
  as a required argument; it never picks a default. Step progress travels on it
  and never on the event bus, which publishers outside a run share; so do the
  execution messages of the sites that hold one, as `runner.message` events
  carrying their severity as a field. A site with no `RunOutput` in scope —
  boot and dispatch, but also a few helpers reached from inside a run, such as the
  attempt lifecycle in `step-attempt.ts` — writes to stderr instead and therefore
  never reaches the live feed (see [sessions and tracing](sessions-tracing.md)).
- **`LiveFeed`** — same split: the port and `setRunnerLiveFeed` in `src/shared/runtime/`,
  `FileLiveFeed` and its construction from the environment in `src/entry/output/`. The
  event bus writes to the feed it was given, so a child process inherits the
  parent's feed because the entry point wired it, not because the bus looked it up.
- **Abort scope** — `createAbortScope()` in `src/execution/abort.ts` holds the
  interruption state of one execution tree: whether a signal was received, which
  one, and the runs currently executing steps. `runner.ts` creates one per
  process; the signal handler (`entry/composition/signals.ts`) requests the abort on it and
  persists every active run; the step loop registers each run it executes and
  reads the scope before every spawn, as do the rerun and repair loops; a
  composed child runs under its parent's scope, which is how the interruption
  reaches an in-process child run that never receives `run.aborted`. There is no
  process-wide flag: two scopes never observe each other, so a test can drive an
  interruption in-process.

The event bus (`shared/runtime/events.ts`) and the configured live feed stay process-wide
on purpose: an in-process child run must write to the same feed as its parent,
and every process has exactly one. Tests reset them (`resetRunnerEventBus`,
`setRunnerLiveFeed(undefined)`) rather than scope them.

Outside `src/`:

```text
examples/builtin-reviews/ executable review-step reference
bin/lancenuit   verb-oriented wrapper
```

### The dashboard

`src/dashboard/ui/` is the only part of the repository that ships code for a
browser, so it is the only one with a build of its own. Its server side runs
against explicit ports and never reads `env` past its composition root:

```text
src/dashboard/home/  the files under ~/.lance-nuit/ui/, one owner each:
                             FileUserList, FileProjectList, FileLaunchStore
                             (openDashboardHome binds the three to one home)
src/dashboard/read-model/      every dashboard read, bound once as the ReadModel port
  run-facts.ts               how a run ended (stop, failure, budget, approval,
                             closure), read once for the inbox and the read API
  read-api.ts                the read API's projection: every root run, filtered
  read-api.schema.ts         its published contract, v1; generates docs/read-api/v1/
src/dashboard/ui/              server side
  server.ts                  composition root: builds UiDeps, starts node:http
  deps.ts                    UiDeps — readModel, home, launcher, terminals, workItems,
                             corsOrigins
  router.ts                  host, method and same-origin checks, the read API's
                             preflight, then the ROUTES table
  routes/                    one module per /api resource; `open` or `operator` access;
                             `v1.ts` is the read API, a published contract
  http/                      respond, body, guards, identity, cors: the HTTP helpers
  verbs.ts                   which verbs an item admits, and their exact argv
  launcher.ts                VerbLauncher: spawns the runner detached, records the launch
  tmux.ts, terminals.ts,
  terminal-viewers.ts        the embedded terminals
  static-files.ts, markdown.ts, cookies.ts
src/dashboard/ui/app/          React 19 + TypeScript sources of the front end
  index.tsx                  entry point: QueryClientProvider + RouterProvider into #app
  router.tsx                 TanStack Router route tree on the hash; search params
                             validated by pure functions of lib/
  App.tsx                    root gate (unreachable server, identity page), the
                             stats and terminal pages, the route error screen
  api/                       client.ts, the only HTTP code (reads throw ApiError,
                             writes resolve an ApiResult union); queries.ts, the
                             TanStack Query keys, options and poll; mutations.ts,
                             every write and its toast; types.ts, type-only
                             re-exports of the server's DTOs
  store/ui-store.ts          zustand: client-only state (search, replies, open
                             folders, toast, last inbox address); no server data
  hooks/                     keyboard, attention notifications, debounce
  lib/                       pure derivation and formatting, one module per screen
                             concern (items, inbox, sheet, run-timeline, report...),
                             unit-tested
  components/                one folder or file per zone of the screen
  styles/tokens.css          the only global stylesheet; everything else is a CSS Module
src/dashboard/ui/static/       index.html, plus the built app.js and app.css
```

The server is authoritative for actions. Each item it serves carries `busy`
and `verbs`, the offers `verbsFor` computes from the same admission rules and
the same argv builder that `POST /api/actions` applies; the front end renders
those offers and holds no copy of the rules. A route reaches the filesystem
only through `home` or `readModel` and a process only through `launcher` or
`terminals`: `UiDeps` is the whole seam between a route and the machine.
The front end imports server types only as `import type`: nothing from the
server side enters the bundle.

The server side reads work items only through `src/dashboard/read-model/`
(`index.ts` is its public surface, and the only module allowed to import
`src/run/record/`, `src/work-items/store/` and `src/run/stats/`; a Semgrep rule enforces the
direction). It projects snapshots into the DTO the front end renders. It takes
the work-item paths from `workItemLayout` and a stopped gate's decision from
`gateDecisionStatus`, both in `work-item-store`, the rule the runner's gate and
`--inspect` read too. Every run it serves is read through the run record's
`readRun`. The status is `effectiveStatus`, asked with the runner's `isRunHeld`
(the run lock, or for a composed child the lock of the run that composed it, up
to the root): a snapshot without a verdict that no live process holds is served
as an interrupted `ABORTED` run, so the dashboard and a later resume agree on
what is live. The steps and attempts of a run are read from its snapshot; the
run's timeline comes from `readRunHistory`, which adds the journal events for
display. Two of its readers take
content a pipeline wrote rather than runner state: `Item.title`, the first
`# ` heading of `artifacts/ticket.md` (a leading ticket key dropped), read
from a bounded prefix of the file and absent when there is none, and `readReport`, which validates
`artifacts/report.json` field by field against the current run
([delivery report](work-item-layout.md#delivery-report-artifactsreportjson)).
Both read the effective work-item directory, so a worktree run shows its
worktree copy, and neither calls the work-item provider. `readStats`
(`stats.ts`) serves the ticket-costs screen: it walks every root run of every
listed project on request, never from the poll, and merges the external
archive described in [usage](usage.md#ticket-costs).

In the front end, the address is the source of truth for where the reader is —
chip, item, sheet tab and file, stats filters (`lib/inbox-address.ts`,
`lib/stats-search.ts`) — the query cache for what the server said, and the
zustand store only for what neither owns. No state is copied from one to
another; `InboxScreen` is the one place that writes a corrected inbox address
back.

`bun run ui:build` bundles `app/index.tsx` with esbuild into
`static/app.js` and `static/app.css`, which the static handler serves verbatim.
Those two files are build products: they are git-ignored, never edited, and
rebuilt by `bun run ui:dev` on every save. The bundle is self-contained — React
is inlined and no runtime dependency is added — so packaging checks are
unaffected. `scripts/build.mjs` runs the front-end build before copying
`static/` into `dist/`.

Every `*.module.css` is scoped to the component beside it; `styles/tokens.css`
holds what cannot be scoped without losing its meaning: the custom properties,
the element reset, and the few classes that describe a value rather than a
component (`.mute`, `.small`, `.tag`, `.proj`).

Top-level integration and public-surface tests are grouped under `tests/` by domain:
`tests/dsl/`, `tests/pipeline/`, `tests/project/`, and `tests/runner/`. Tests that are
tightly coupled to a lower-level module remain beside that module (for example under
`src/entry/boot/`, `src/agents/`, or `src/run/record/`). The public DSL is exposed through generated project
declarations rather than by making every internal runner type public.

## 3. How a pipeline is assembled

A pipeline is a TypeScript definition. At load time, the runner combines it with
configuration, prompts, capabilities, and extractors:

```text
pipeline definition (.ts)       project config
  order, roles, orchestration      profiles, step overrides, budgets
           |                                  |
           +--------------+-------------------+
                          v
                 pipeline loader
              import -> normalize -> validate

promptTemplate() / promptFile() ------------> command
extractor + report file --------------------> fix context
```

Review entries are ordinary steps. The
[`examples/builtin-reviews`](../examples/builtin-reviews/README.md) example shows
a complete set; a project should copy only the checks it actually needs and
express project-specific commands directly in TypeScript. `when` is an admission/precondition, `require` is an environment
guard, `report` and `errorExtractor` describe machine output, and `onFail`
declares retries or repair explicitly.

## 4. Boot order

The order of the boot registry is part of the runner contract:

```text
parseRunnerArgs()
  |
  +--> commands (--help, --typecheck, --inspect, --logs, --clean, ...)
  |       commands exit without taking a run lock
  |
  +--> validate dispatch arguments
  |
  +--> BOOT[]
          worktree       optional git worktree and cwd switch
          pipeline path  explicit path or builtin lookup
          config         project/user configuration loading
          context        cwd, ticket, paths, stores, and runner directory
          lock           stale-safe lock for the current project cwd
          stack          optional Docker readiness preflight
          worktree-ready optional project hook once the stack is ready
  |
  +--> loadPipelineDefinition() once
  +--> selectDispatch()
  +--> clean-tree guard for a fresh top-level run
  +--> loadOrCreateRun()  definition and selection; run-record's openRun()
                           restores or creates the run
  +--> live feed and step loop
```

A dispatch child inherits the parent context. It cannot dispatch again: its argv
carries the ticket, the pipeline and the propagated options, never `--scan`. The
parent coordinates; the child executes the actual steps.

Only the dispatch children the runner spawns itself inherit its internal state:
`RUNNER_LOCK_HELD`, `RUNNER_IN_WORKTREE` and `RUNNER_LIVE_FEED`, all named in
`shared/env/runner-env.ts`. Every process starts through
`spawnSupervisedProcess` (`shared/process/process-runner.ts`), which removes them
by default; only `selfSpawnRunner` asks to pass them on. Bash steps, admission
commands, sources, agent backends, tracker CLIs and project hooks therefore get the
environment without them (`RUNNER_BIN` and `RUNNER_DIR` stay), so a runner started
from any of them takes the lock, applies the worktree guards and writes its own
journal. A hook that relaunches `lancenuit` in the same checkout is refused by the
lock its parent holds instead of running beside it.

The same primitive owns the rest of a process's life: one deadline rule (a
positive `timeoutMs`, `null` for none, anything else for the 900-second
default), one teardown (clean a group a descendant kept alive, wait for the kill,
release the streams), and a typed kill (`ProcessKill`: `timeout`,
`no-first-event`, `budget`, `cost-unaccounted`, `signal`, `cleanup`) carried by
the result. Readers branch on the cause; the text a log shows is derived from it.

## 5. The step lifecycle

```text
budget exceeded? ---- yes ----> run stops, remaining steps stay pending
       | no
       v
admission (`when`, freshness) ---- skip ----> skipped (a done step stays done)
       | pass
       v
environment guard (`require`) ---- fail -> hard failure, no agent spawn
       | pass
       v
attempt
  bash   -> exit status
  agent  -> provider result + structured verdict
  fn     -> action result
       |
       v
success? ---- yes ----> done
       | no
       v
error extractor -> fix context -> failure policy
       |
       +--> rerun
       +--> fresh fix session -> retry
       +--> resume an earlier step's session -> retry
       +--> one-shot fix
       +--> warning / stop / failed
```

An extractor enriches a fix prompt; it never changes the underlying command's exit
status. A verdict with `"blocked": true` reports an environment obstacle that code
cannot repair, so the runner stops cleanly instead of burning fix attempts. A
`BLOCKED:` prefix on a reason says the same thing in prose, and is read at two
boundaries only — the verdict parser and the normalization of a backend result. The
step loop reads the resulting `failCause` field and never prose. See
[failures, retries, escalation](failures-retries-escalation.md).

Every attempt has a durable identity and log. The state snapshot is the
execution record, attempts included; the event journal is a trace the timeline
displays.

### Who decides that a step runs

Whether a step runs on this invocation is decided in two places, in this order,
and each rule they read has one owner:

| Decision | Owner |
| --- | --- |
| **Re-admission**: whether a settled step goes through admission again, and whether this invocation's `--steps` or `--skip` leaves it out | `execution/step/step-loop.ts` (`executeRunSteps`, `leftOutBySelection`). `execution/step/load-or-create-run.ts` decides the only selection a resume applies to the snapshot and, for `--start-at`, the fork source (`checkForkSource`: source choice, pre-check, refusals), and `openRun` applies it; a fork is created by `forkRun` in `run/record/run-opening.ts` |
| **Admission**: budget, `when`, a pending rejection, the stamp of a stamped step (skipped `up to date` when `fresh`, unless a pending rejection forces it, or the target of a fork while it is still `pending`; before that target a fork admits only `rerunOnResume` steps), the interruption guard, then the environment guard | `execution/step/step-admission.ts` (`admitStep`; `skipForOperatorSelection` settles a step the selection left out, or keeps the status of one whose last pass is unfinished). The reading admission makes travels with the `ready` admission to the pass |
| **Freshness of a stamped step**: `none`, `fresh` or `stale` against its stamp | `work-items/store/step-lock.ts`, the only reader and writer of `artifacts/lock.json` (`stepFreshness`, `clearStamp`, `commitPass`, `readLock` for the dashboard). The pass (`execution/step/step-pass.ts`) is the only caller that writes: it clears the stamp before the first spawn, settles `done`, then writes the stamp |
| **Resume classification**: which steps a resume re-admits (those declaring `input`, `output` or `rerunOnResume`), which of them are stamped, the build errors for a step declaring none and for two producers of one artifact, and the orchestration nodes and work-item source step that keep the authority of their status | `definition/definition.ts` (`isStamped`, `rerunsOnResume`, `readmittedOnResume`, `stepsWithoutDeliverable`, `producerConflicts`), shared by the build, the loader's validation (`definition/validation/structure.ts`), admission, the loop and the resume header |

One run fact beside the decision is runtime-only and never persisted
(`run/record/run.ts`): `Run.executing`, whose members `updateStep` alone decides
and which `abortRun` reads, so that a signal interrupts the steps this process is
running, each charged its own live estimate, and never one a dead runner left
`running`. What the run record still decides, and what the deliverables decide
instead, is tabled in
[persistence](persistence.md#the-run-record-and-the-deliverables).

## 6. Capability lookup

The runner reads frontmatter from skills and agents because provider capabilities
can impose axes such as `model`, `effort`, or `context: fork`. The preflight and the
runtime lookup share the same suffix rules:

```text
qualified skill: plugin-name:review
  -> plugin-name/skills/review/SKILL.md

qualified agent: plugin-name:browser
  -> plugin-name/agents/browser.md
```

For a historical kit checkout, the runner recognizes
`<kit>/lance-nuit/runner` and probes `<kit>` first. For a standalone checkout,
it probes the runner root itself. Both layouts then fall back to:

1. `<project>/.claude`
2. `~/.claude`

Set `PIPELINE_CAPABILITY_ROOTS` when capabilities are installed outside those
locations. Explicit roots are searched first and use the platform path delimiter.

## 7. Persistence and observability

A run keeps operational state close to its work item:

```text
.lance-nuit/work-items/<ticket>/
├── artifacts/       business outputs declared by the pipeline
├── reports/         machine and human review reports
├── runs/<pipeline>/<run-id>/
│   ├── feed.jsonl
│   └── steps/<step>/attempt-001/output.log
└── decisions/       approval records when the pipeline declares them
```

The run's snapshot, journal, `latest` flag, closure and lock are rows of the
global runs database (`~/.lance-nuit/runs.sqlite`), not files of the work item.

Persisted formats (the run snapshot and journal, stored in the runs database) and configuration files
(`config.json`) are read through runtime schemas (`run/record/schema.ts`,
`run/record/journal-schema.ts`, `shared/env/config.schema.ts`). Two rules keep that boundary
honest:

- The types stay hand-written interfaces (`PersistedRun`, `PersistedStepState`,
  `PipelineConfig`). Schemas import the interfaces and prove their agreement at
  compile time; interfaces never import a schema, and no type reachable from the
  DSL is inferred from one. The installed DSL declarations must contain no
  reference to `zod` (`tests/project/declarations-no-zod.test.ts` guards it).
- The diagnostic policy is set per boundary: a malformed `config.json` stops the
  runner and names the file; a malformed snapshot is treated as absent by
  discovery and reporting readers, with the reason available separately
  (`diagnoseRunSnapshot`), while execution refuses to select that run or fall
  back to a new one; a line
  of the former central history (`pipeline-history/runs.jsonl`, read by its
  import through `run/stats/history-schema.ts`) that fails its schema is skipped
  so one truncated write never costs the whole file (`diagnoseHistoryEntry`); a
  malformed `pricing.json` is reported once by name and treated as absent
  (`shared/env/pricing.schema.ts`), because pricing is optional and the backends
  that price from it must keep working without it; **no line of the run journal (`run_events`,
  `run/record/journal-schema.ts`) is ever discarded** — a reader classifies every
  line as `known`, `unknown` (a type outside the contract), `invalid` (a contracted type
  whose payload was refused, kept with its reason) or `skipped` (not an event at
  all), and the four counters are reported per run by `--inspect`
  (`diagnoseRunJournal`). As in the history schema, an optional field of the
  wrong kind reads as absent rather than refusing the event: only the fields a
  reader needs to act on decide validity, because an event refused whole is an
  event absent from the resume projections.

The same two rules cover the formats the runner only reads. The NDJSON event
stream of each agent backend (`engine/backends/*/events.schema.ts`) and the
output of `docker compose ps` (`entry/env/docker-stack.schema.ts`) come from tools the
runner does not version, so their schemas never reject: an unknown event type
falls through a fallback branch and is ignored, a field of the wrong kind reads
as absent, and an unreadable `docker compose ps` entry is skipped — a required
service missing from the result is then reported as absent by the preflight.

Writes go through `writeFileAtomic` (`shared/lib/atomic-write.ts`) where
atomicity matters: a temporary named after the writer's pid plus a random part,
then a rename, and the temporary removed on failure. A process interruption
therefore leaves either the previous valid file or a complete new one, and two
concurrent writers never publish each other's half-written bytes. Logs and events remain useful even when a provider is killed before its final
result event.

The console report is the human-facing projection. The figures the history sums
(cost, tokens, elapsed time) are computed from the snapshot at each save, without
reading provider state. Pricing is optional; exact provider-reported cost wins over token estimation. One
rate table type (`ProjectPricing`) and one currency rule
(`projectPricingForModel`, `contracts/pricing.ts`: a table in another currency
than the dollar prices nothing) serve the runner and the history readers alike.

What a run spent is read in one place, `runSpend` (`run/record/cost-accounting.ts`):
the amount the ledger is seeded from — the total a finalization materialized, or
the step totals of a run still in flight — with whether it is an estimate and
whether it is a floor (`≥`: `costIsLowerBound`, or a composed child still
running, whose spend reaches its node only once it returns). The console report, the history
entry, the dashboard's sheet and recap and the statistics page print that reading;
a step or an attempt is read the same way from its own figures (`figuresSpend`),
and its tokens with `runUsage` and `measuredTokens` (`cost-figures.ts`), which
also defines once what "an attempt measured something" means. The dashboard read
model hands each screen a ready cost (`ItemCost`: amount, estimate, floor); the
browser prints the cost of a run, a step or an attempt as served. The one sum
left in the browser is the stats page's summary cards, which add the costs of
the tickets its filters keep. The precedence between the two cost
stops — the budget before unpriced spend — is `costStopOf` (`budget.ts`), which
the run's ending, its outcome and every gate read.

What a run still owes is read in one place too, `remainingWork`
(`run/record/run-predicates.ts`): the steps not yet settled, and whether a
settled run still owes its verdict. The step loop, the resume decision, the
opening of a run, `--run` and the dashboard all ask it. It reads step statuses
only: a composed node is `done` once its last child settled, and a skipped node
is an operator's decision, whatever its orchestration state still lists.

The storage of a run — its database rows, the `is_latest` flag, the lock and the
log directory under `runs/<pipeline>/` — is known only to
`run/record/stores/run-storage.ts` and the SQLite store it drives
(`run/record/stores/sqlite-run-store.ts`, over `run/db/`). Readers ask it by
intention: `resolveLatestRun` and `latestRunHolder` for the run the next
invocation would resume, `listWorkItemRootRuns` for the runs a work item holds,
`bindChildRunDir` to allocate and bind a child run, and `attemptCommandPath`
for the command kept beside an attempt log.

Inside `run/db/`, every write of a `runs` row goes through `runs-table.ts`, and
the operations on the database as a whole through `runs-maintenance.ts`: the hot
backup (`VACUUM INTO`), the rebinding of a moved project and the purge of old
finished lineages, each in one `BEGIN IMMEDIATE` transaction. A project root moves
by one rule, `project-remap.ts`, shared by `db rebind` and
`import-runs --remap-project`. The commands (`entry/commands/runs-db.ts`) resolve
paths, judge statuses and remove log directories; the SQL stays in `run/db/`.

The run record — snapshot, journal, attempt logs, transitions, cost ledger and
budget — is the `src/run/record/` module: code outside it imports
`run/record/index.ts` only, and the files named below are its internals.
Run and step transitions during execution have one owner, `run/record/run-transitions.ts`:
the step status with its timestamps and reason (`updateStep`), the verdict an
attempt established (`recordStepVerdict`), an absorbed non-blocking failure
(`absorbStepFailure`), a clean stop (`stopRun`), a manual interruption
(`abortRun`), and the final verdict, outcome, totals and `run.finished` event
(`finalizeRun`). Each operation writes the fields that must change together and
the journal event that records them. What a status means has one owner too,
`run/record/run-status.ts`: the status a reader shows (`effectiveStatus`, with
whether a live process holds the run as a parameter, which `isRunHeld` in
`stores/run-storage.ts` answers), what each status says (a verdict, completed, a
failure, waiting on somebody, resumable), the `≥` of a partial total
(`costIsLowerBound`, in `cost-accounting.ts`), and one precedence table,
`runEnding`, from which `finalizeRun` takes the status, the console report its
headline and the entry point its exit code. The dashboard, `--inspect`,
`lancenuit close`, `clean --keep-failed`, the statistics, the stack stop, the
signal handler and a composing parent all ask it instead of comparing statuses
(`tests/runner/run-status-readers.test.ts` refuses a copy). Reading a run has
one owner as well, `run/record/run-read.ts`: `readRun` returns the snapshot as
written and the status a reader shows; `readRunHistory` returns the snapshot's
attempts with the journal events, for display. Every transition saves the
snapshot before it journals, so no reader reconciles the two. The dashboard, `--inspect`, `--logs`, `clean`, `close`, the dispatch
loop and `--run` read through it, and a run is opened for execution by
`openRun` (below); outside the module, only a few ports still name a store
(`tests/runner/run-read-readers.test.ts` lists each exception). After an interruption only `finalizeRun`
still moves the run: it keeps `ABORTED` and completes the outcome, the totals
and the snapshot, while the other transitions change neither memory nor
snapshot. Attempt closure (`run/record/attempt-closure.ts`), cost figures
(`run/record/cost-accounting.ts`) and budget stops (`run/record/cost-stop-events.ts`) keep
their own owners. The step layer reaches them through three operations of the
entry: `openAttempt` and `settleAttempt` (`run/record/attempt-lifecycle.ts`)
number and persist an attempt before spawn, then journal it; close it, record
its verdict, charge the ledger, persist it, journal its end and record a live
guard's stops; every
site about to spend asks `costGate`, which decides and records the stop; and
`openRunLedger` opens the ledger an execution spends against. The other fields
the step layer and the entry point move during execution have named operations
too (`run/record/step-bookkeeping.ts`), each of which writes its field, the
snapshot, and the journal event that records it: a retry quota spent or
given back (`consumeRetry`, `refundRetry`), the session a step continues
(`bindSession`), a source it could not read (`recordUnavailableSource`, journal
only) and the decision `--approve` or `--reject` recorded (`recordDecision`); no
code in `step/` or `entry/` calls `saveRun`. The persisted child reference of a composed run — the record a
`runPipeline` or `forEachPipeline` node keeps in the parent snapshot for each
child call — and the node state that holds them (`openOrchestration`, which
also records the run's lineage in the snapshot that opens the node, and
`freezeOrchestrationItems`) move through `run/record/child-transitions.ts` only: declared
`pending`, committed and bound to a child run id, skipped, failed at launch, or
settled from the child's own verdict with the `pipeline.child.started` and
`pipeline.child.finished` events. The composition code
(`step/pipeline-orchestration*.ts`) orders the cycle of a child — gate, boot,
execution, reconciliation, settlement — and calls those operations, cost
accounting for the child's spend and `finalizeRun` for its verdict, without
restating their rules. Restoration
on resume rebuilds state and is not a transition. Opening a run is one
operation of the entry, `openRun` (`run/record/run-opening.ts`): it selects the
run directory, reads the snapshot (never the journal), merges it with the
definition, settles the attempts a crash left open, records this invocation's
location and a new unmetered authorization in one save, then journals
`run.resumed` before the facts it settled, or creates the run and journals
`run.started`; a `PASS` run is opened read-only and written by nothing; it returns whether it resumed, which the step loop
reads instead of deriving it again. `execution/step/load-or-create-run.ts` keeps the policy:
the definition a snapshot runs against and the selection, which `openRun`
calls at the point where each applies; it reads the steps and says which to
exclude, and `openRun` writes them; `forkRun` creates the run a `--start-at` forks and closes its source `SUPERSEDED`. Admission journals its skips and the
sources it could not read through `recordSkip` and `recordUnavailableSource`
(`run/record/step-bookkeeping.ts`), so nothing outside the module saves the run
or appends to its journal: neither `saveRun` nor `appendRunEvent` is exported. Which of the snapshot and
the journal is believed for each concept, and what each crash window leaves behind, is tabled in
[persistence](persistence.md#which-record-is-authoritative).

Only the module writes a run. The mutable `Run` and `RunStep` are its internals
(`run/record/run.ts`); everything outside holds a `RunView` and `RunStepView`
(`run/run.ts`), read-only at every depth — fields, nested records such as the
outcome, an attempt or a child reference, and lists — and defined from the
persisted shape rather than from the mutable one. `openRun`, `openAttempt`,
`openOrchestration` and `declareChild` hand views out; each operation of the
entry takes a view back and recovers the run it shows with `writable`, the one
place the module turns a view into its record. The run's figures leave the
module read-only too (`runUsage`): a total summed from a single step is that
step's own usage. The `RunBudget` ledger an execution
spends against is not part of the run and stays a plain object.

Three checks hold the rule, and each covers what the one before cannot:

- **`tsc`** refuses a write through a view: an assignment, `delete`, `++`, or an
  array method on a field, a nested record or a list. It does not refuse a view
  given to a mutable type of the same shape — a `StepControl` parameter, a
  `RunOutcomeState` variable — which TypeScript accepts for any object without
  a list, nor `Object.assign` or `Reflect.set` on a view.
- **ESLint** (`eslint.config.mjs`) refuses, in production code outside the
  module, an assertion to a mutable run or persisted record (`as Run`,
  `as PersistedStepState[]`).
- **`tests/runner/run-view-readonly.test.ts`** checks three things. A probe of
  the step layer cannot compile a write through a view. The entry hands out no
  mutable part of an executing run, nor of a value it carries; the copies a
  reader returns and what a store is given to serialize are listed there, each
  with its reason. And every write in production code outside the module (`src/`
  without `src/run/record/` and tests) is scanned with the checker: a write whose
  object, or any object it was read from, has a run shape — a persisted record,
  a view, a control, a usage, a session, a lineage entry — fails the test, seen
  through casts and through `Object.assign`, `Object.defineProperty` and
  `Reflect.set`. That catches the aliases `tsc` accepts, wherever the write
  lands. The few writes on such a shape that are not a run (a backend adjusting
  the figures it parsed, before the run record copies them) are listed with
  their reason; a new one fails until it is argued for.

None of them proves what a deliberate bypass hides: a value whose type no longer
names a run shape — a view passed through `unknown` or a generic parameter and
written there, or copied into a hand-written type of the same fields — or a
write in test code or inside the module. A store injected into `openRun`
receives the snapshot and the events to serialize, which share the run's nested
values: it must not write what it is given.

## 8. Profiles, backends, and the two escalations

An agent step has two explicit selectors: `backend` chooses the provider and
`profile` chooses its semantic role. The effective model/effort policy is resolved
from `profiles.<role>.backends.<backend>` (built-in policy plus project overrides).
The runner does not automatically fall back to another backend when a policy or
provider is unavailable. Provider-specific `options` configure technical behavior;
they do not define the nominal model or effort.

The runner has two independent escalation paths:

- **Capacity escalation** (`onFail.escalate`) retries a failed step with a higher
  effort rung and/or another model on the same selected backend. It consumes the
  step/run budget and remains part of the technical failure loop.
- **Human/work-item escalation** (`workItemEscalateStep` or
  `humanReview`) publishes a structured tracker note, moves the ticket to
  `escalate`, and may stop behind a human gate. It is a business transition, not a
  provider retry.

See [`failures-retries-escalation.md`](failures-retries-escalation.md) and
[`human-control.md`](human-control.md) for the authoring APIs.

## 9. Extension boundaries

| Need | Extension point |
|---|---|
| Add an execution provider | `AgentBackend` factory, listed under `backends` in an `ExtensionManifest` |
| Add a ticket system | `WorkItemGateway` adapter, listed under `workItems` in an `ExtensionManifest` |
| Add a project quality check | a `bashStep`, `llmStep`, or `actionStep` in the pipeline |
| Add a pipeline | `.lance-nuit/pipelines/<name>.ts` |
| Add a reusable fix parser | A runner-distributed `extractors/<name>.ts` module exporting `extract`, registered in `extractors/registry.ts` |
| Prepare a run environment | a project worktree hook |

The runner stays small by keeping these concerns behind ports and registries. A new
project pipeline should normally use the injected DSL; it should not import internal
step-loop or persistence modules.
