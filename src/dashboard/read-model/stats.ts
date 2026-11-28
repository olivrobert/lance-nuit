//
// What every ticket cost, across every listed project: one row per ticket,
// summed over its ROOT runs.
//
// The runs are the projects' history as `lancenuit stats` reads it
// (`readHistoryRuns`), in one read of the runs database for every listed
// project: each with the amount the console report and the morning box print
// (`runSpend`, recorded on its row), those imported from the former
// `pipeline-history/runs.jsonl` included. The CLI and this page list the same
// runs at the same amounts. Only a run without a `parentRunId` is summed: a
// composed child's spend is already inside its parent's ledger, the one the
// budget was enforced against.
//
// Which tickets are bugs and which are features is the user's vocabulary, not
// the runner's: `~/.lance-nuit/ui/stats.json` maps pipeline names and artifact
// files to a kind. Without it every ticket is `other`. The same file lists the
// pipelines that deliver a ticket — as opposed to one that only triages it — and
// the most recent run of one of those is how the ticket ended. It also lists the
// steps that ship the work, such as pushing a merge request: a ticket passes
// once a run reached one of them, and a delivery run that passed without
// shipping anything is no success. Reaching it is enough — a shipping step that
// failed failed on the handover (a revoked token, a locked git config), after
// the work itself was finished.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asFiniteNumber, asRecord } from "../../shared/lib/json-values.js";
import type { HistoryEntry, HistoryRun, PersistedRun, RunStatus } from "../../run/index.js";
import { effectiveStatus, isCompleted, readHistoryRuns, runSpend, type Spend } from "../../run/index.js";
import { reportedCost } from "./cost.js";
import { workItemLayout } from "../../work-items/index.js";
import { dashboardPaths } from "../home/index.js";
import { type ProjectEntry, type ReadModelOptions, readProjects, ticketUrl, workItemsRoot } from "./projects.js";
import { runsLocationOfProject } from "./runs.js";
import { isTicketToken } from "./tickets.js";
import type {
  ItemStatus,
  StatsRead,
  StatsRun,
  StatsSource,
  StatsTicket,
  StatsHandover,
  TicketKind,
  TicketOutcome,
} from "./types.js";

/** Classification rules, in `~/.lance-nuit/ui/stats.json`. */
export const STATS_CONFIG_FILE = "stats.json";

/** An artifact read to classify a ticket stays small: a kind, a triage verdict. */
const ARTIFACT_READ_LIMIT_BYTES = 64 * 1024;

/**
 * One artifact rule of `stats.json`.
 *
 * - `{ file, kind }`: the file exists, the ticket is `kind`.
 * - `{ file, field }`: the file is JSON, its top-level `field` names the kind.
 * - `{ file }`: the file's trimmed text names the kind.
 */
interface ArtifactRule {
  file: string;
  field?: string;
  kind?: TicketKind;
}

interface KindRules {
  pipelines: Record<string, TicketKind>;
  artifacts: ArtifactRule[];
}

/**
 * `delivery` of `stats.json`. `pipelines`: those whose most recent run is the
 * ticket's outcome, `null` for all. `steps`: the step ids that ship the work,
 * `null` when a passing run is enough.
 */
interface DeliveryRule {
  pipelines: ReadonlySet<string> | null;
  steps: ReadonlySet<string> | null;
}

type JsonRead = { status: "absent" } | { status: "ok"; value: unknown } | { status: "invalid"; error: string };

function readJson(path: string | null): JsonRead {
  if (!path) return { status: "absent" };
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    // An optional file: no rules, and the screen still renders.
    return { status: "absent" };
  }
  try {
    return { status: "ok", value: JSON.parse(text) };
  } catch (error) {
    return { status: "invalid", error: error instanceof Error ? error.message : String(error) };
  }
}

function uiFile(name: string, options: ReadModelOptions): string | null {
  const dir = dashboardPaths(options.env ?? process.env)?.dir;
  return dir ? join(dir, name) : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A classification word the screen knows, or `undefined` for anything else —
 *  `auto`, a typo, a word from another vocabulary — so the next rule decides. */
function kindOf(value: unknown): TicketKind | undefined {
  const word = typeof value === "string" ? value.trim().toLowerCase() : "";
  return word === "bug" || word === "feature" || word === "other" ? word : undefined;
}

function parseKindRules(value: unknown): KindRules {
  const root = asRecord(asRecord(value)?.kinds);
  const pipelines: Record<string, TicketKind> = {};
  for (const [name, kind] of Object.entries(asRecord(root?.pipelines) ?? {})) {
    const parsed = kindOf(kind);
    if (parsed) pipelines[name] = parsed;
  }
  const artifacts: ArtifactRule[] = [];
  for (const entry of Array.isArray(root?.artifacts) ? root.artifacts : []) {
    const rule = asRecord(entry);
    const file = text(rule?.file);
    // A rule naming a path is dropped: rules come from a hand-edited file, and a
    // `..` in it must not turn classification into a read anywhere on disk.
    if (!file || !isTicketToken(file)) continue;
    const field = text(rule?.field);
    const kind = kindOf(rule?.kind);
    artifacts.push({ file, ...(field ? { field } : {}), ...(kind ? { kind } : {}) });
  }
  return { pipelines, artifacts };
}

/** A missing or empty list is no rule. */
function nameSet(list: unknown): ReadonlySet<string> | null {
  const names = Array.isArray(list) ? list.map(text).filter((name): name is string => name !== undefined) : [];
  return names.length > 0 ? new Set(names) : null;
}

function parseDelivery(value: unknown): DeliveryRule {
  const delivery = asRecord(asRecord(value)?.delivery);
  return { pipelines: nameSet(delivery?.pipelines), steps: nameSet(delivery?.steps) };
}

/** A composed pipeline prefixes its steps (`delivery.create-mr`): the rule
 *  names the step, wherever the pipeline nests it. */
function isShippingStep(id: string, steps: ReadonlySet<string>): boolean {
  return steps.has(id) || steps.has(id.slice(id.lastIndexOf(".") + 1));
}

/** `shipped` when a shipping step completed, else `failed` when one ran and
 *  failed; a skipped or pending one was never reached. */
function handoverOf(state: PersistedRun, steps: ReadonlySet<string> | null): StatsHandover | undefined {
  if (steps === null || !Array.isArray(state.steps)) return undefined;
  const reached = state.steps.filter((step) => isShippingStep(step.id, steps)).map((step) => step.status);
  if (reached.includes("done")) return "shipped";
  return reached.includes("failed") ? "failed" : undefined;
}

function readArtifact(workItemDir: string, file: string): string | undefined {
  try {
    const body = readFileSync(join(workItemLayout(workItemDir).artifactsDir, file));
    return body.length <= ARTIFACT_READ_LIMIT_BYTES ? body.toString("utf-8") : undefined;
  } catch {
    // Absent is the common case: most rules match only some pipelines.
    return undefined;
  }
}

function kindFromArtifact(rule: ArtifactRule, body: string): TicketKind | undefined {
  if (rule.kind) return rule.kind;
  if (!rule.field) return kindOf(body);
  try {
    return kindOf(asRecord(JSON.parse(body))?.[rule.field]);
  } catch {
    // A half-written or foreign JSON file classifies nothing.
    return undefined;
  }
}

function kindFromArtifacts(rules: KindRules, workItemDirs: readonly string[]): TicketKind | undefined {
  for (const rule of rules.artifacts) {
    for (const dir of workItemDirs) {
      const body = readArtifact(dir, rule.file);
      const kind = body === undefined ? undefined : kindFromArtifact(rule, body);
      if (kind) return kind;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/** A run on its way to a ticket row: the view, plus what classification needs. */
interface CollectedRun {
  project: string;
  ticket: string;
  run: StatsRun;
  /** Work-item directories to read classification artifacts from, in order. */
  workItemDirs: readonly string[];
}

/** The figures of a run, from its row and snapshot, before they are checked. */
interface RunFigures {
  /** `usd` still unchecked: an imported history line was a file anybody may have edited. */
  spend: Omit<Spend, "usd"> & { usd?: unknown };
  activeMs: unknown;
  createdAt: unknown;
  updatedAt: unknown;
  handover: StatsHandover | undefined;
}

/** A run view from figures of either record: a figure that is not a usable
 *  number or stamp is left out rather than shown as zero. */
function statsRun(identity: Pick<StatsRun, "runId" | "pipeline" | "status" | "source">, figures: RunFigures): StatsRun {
  const usd = asFiniteNumber(figures.spend.usd);
  const { estimated, lowerBound } = figures.spend;
  const cost = reportedCost({ estimated, lowerBound, ...(usd !== undefined ? { usd } : {}) });
  const activeMs = asFiniteNumber(figures.activeMs);
  const createdAt = text(figures.createdAt);
  const updatedAt = text(figures.updatedAt);
  const { handover } = figures;
  return {
    ...identity,
    ...(cost ? { cost } : {}),
    ...(activeMs !== undefined && activeMs >= 0 ? { activeMs } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(handover ? { handover } : {}),
  };
}

/** A run read from its snapshot. Its `status` is the one the morning box shows
 *  for the same run: a dead runner's RUNNING snapshot is an interrupted run here
 *  too. Its active time is the snapshot's ledger, which only a full snapshot holds. */
function snapshotRunView(
  run: HistoryRun,
  state: PersistedRun,
  status: ItemStatus,
  steps: ReadonlySet<string> | null,
): StatsRun {
  return statsRun(
    { runId: run.entry.runId, pipeline: state.pipeline || (run.entry.pipeline ?? ""), status, source: "live" },
    {
      spend: run.spend,
      activeMs: runSpend(state).durationMs,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      handover: handoverOf(state, steps),
    },
  );
}

/** The status of a run only the history kept. Its runner finished long ago, so
 *  no process can hold it: a status without a verdict reads as interrupted, as
 *  it would live. */
function lineStatusOf(value: unknown): ItemStatus {
  const status = typeof value === "string" ? (value as RunStatus) : undefined;
  return effectiveStatus({ status }, () => false).status;
}

/** A run only the history kept (imported from `runs.jsonl`): it holds no active
 *  time and no step statuses, so neither is shown. */
function lineRunView(run: HistoryRun, entry: HistoryEntry): StatsRun {
  return statsRun(
    { runId: entry.runId, pipeline: entry.pipeline ?? "", status: lineStatusOf(entry.status), source: "history" },
    {
      spend: run.spend,
      activeMs: undefined,
      createdAt: entry.startedAt,
      updatedAt: entry.endedAt,
      handover: undefined,
    },
  );
}

/**
 * The ticket a run belongs to: the one it recorded, when that is a plain token,
 * else the work-item folder its logs sit in. The recorded one wins because a
 * folder renamed aside — an archived attempt kept next to the ticket — still
 * holds runs of that same ticket.
 */
function ticketOfRun(run: HistoryRun, folder: string | undefined): string | undefined {
  const recorded = run.read ? run.read.state.ticket : run.entry.ticket;
  return isTicketToken(recorded) ? recorded : folder;
}

/** Every root run of the listed projects that belongs to a ticket. */
function projectRuns(projects: readonly ProjectEntry[], steps: ReadonlySet<string> | null): CollectedRun[] {
  const byCwd = new Map(projects.map((project) => [project.cwd, project]));
  const locations = projects.map(runsLocationOfProject);
  const collected: CollectedRun[] = [];
  // The process's runs database, the one every other reader of the dashboard
  // asks: `options.env` locates the dashboard's home, not the runs.
  for (const run of readHistoryRuns(locations)) {
    const project = byCwd.get(run.location.cwd);
    if (!project || text(run.entry.parentRunId)) continue;
    // The folder comes from a path the database recorded: it enters a path only as a plain token.
    const folder = isTicketToken(run.folder) ? run.folder : undefined;
    const ticket = ticketOfRun(run, folder);
    if (!ticket) continue;
    collected.push({
      project: project.name,
      ticket,
      run: run.read ? snapshotRunView(run, run.read.state, run.read.status, steps) : lineRunView(run, run.entry),
      workItemDirs: [join(workItemsRoot(project), folder ?? ticket)],
    });
  }
  return collected;
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

function stampMs(stamp: string | undefined): number {
  const parsed = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function recency(run: StatsRun): number {
  return stampMs(run.updatedAt ?? run.createdAt);
}

function sumOf(values: readonly (number | undefined)[]): number | undefined {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length > 0 ? present.reduce((total, value) => total + value, 0) : undefined;
}

function earliest(stamps: readonly (string | undefined)[]): string | undefined {
  return stamps.filter((stamp) => stampMs(stamp) > 0).sort((a, b) => stampMs(a) - stampMs(b))[0];
}

function latest(stamps: readonly (string | undefined)[]): string | undefined {
  return stamps.filter((stamp) => stampMs(stamp) > 0).sort((a, b) => stampMs(b) - stampMs(a))[0];
}

function sourceOf(runs: readonly StatsRun[]): StatsSource | "mixed" {
  const live = runs.some((run) => run.source === "live");
  const history = runs.some((run) => run.source === "history");
  return live && history ? "mixed" : live ? "live" : "history";
}

/**
 * The ticket's kind, first rule that answers: an artifact the run wrote, then
 * the pipeline of its most recent classified run. A ticket triaged by one
 * pipeline and fixed by another takes the fixing pipeline's kind, because
 * `other` never wins over a real answer.
 */
function ticketKind(
  rules: KindRules,
  newestFirst: readonly CollectedRun[],
  workItemDirs: readonly string[],
): TicketKind {
  const fromArtifacts = kindFromArtifacts(rules, workItemDirs);
  if (fromArtifacts && fromArtifacts !== "other") return fromArtifacts;
  for (const { run } of newestFirst) {
    const kind = rules.pipelines[run.pipeline];
    if (kind && kind !== "other") return kind;
  }
  return "other";
}

/**
 * A ticket passes once a run reached its handover, whatever came after: the
 * work was finished, even when pushing it failed. Otherwise its most recent
 * delivery run decides, and when shipping is the rule a pass that shipped
 * nothing — a skipped merge request, a pipeline that stopped short of it — is
 * `UNSHIPPED`.
 */
function outcomeOf(runs: readonly StatsRun[], delivery: DeliveryRule): TicketOutcome | undefined {
  if (delivery.steps !== null && runs.some((run) => run.handover)) return "PASS";
  const status = runs.find((run) => run.delivery)?.status;
  return isCompleted(status) && delivery.steps !== null ? "UNSHIPPED" : status;
}

function buildTicket(
  key: string,
  collected: readonly CollectedRun[],
  rules: KindRules,
  delivery: DeliveryRule,
  projects: ReadonlyMap<string, ProjectEntry>,
): StatsTicket {
  const workItemDirs = [...new Set(collected.flatMap((entry) => entry.workItemDirs))];
  const newestFirst = [...collected].sort((a, b) => recency(b.run) - recency(a.run));
  const runs = newestFirst.map(({ run }) =>
    delivery.pipelines === null || delivery.pipelines.has(run.pipeline) || run.handover
      ? { ...run, delivery: true as const }
      : run,
  );
  const outcome = outcomeOf(runs, delivery);
  const [first] = newestFirst;
  const project = first?.project ?? "";
  const ticket = first?.ticket ?? "";
  const entry = projects.get(project);
  const url = entry ? ticketUrl(entry, ticket) : undefined;
  const usd = sumOf(runs.map((run) => run.cost?.usd));
  const activeMs = sumOf(runs.map((run) => run.activeMs));
  const firstAt = earliest(runs.map((run) => run.createdAt ?? run.updatedAt));
  const lastAt = latest(runs.map((run) => run.updatedAt ?? run.createdAt));
  const pipelines = [...new Set([...runs].reverse().map((run) => run.pipeline))].filter((name) => name.length > 0);
  return {
    key,
    project,
    ticket,
    ...(url ? { ticketUrl: url } : {}),
    kind: ticketKind(rules, newestFirst, workItemDirs),
    source: sourceOf(runs),
    cost: {
      ...(usd !== undefined ? { usd } : {}),
      estimated: runs.some((run) => run.cost?.estimated === true),
      ...(runs.some((run) => run.cost?.unknown === true) ? { unknown: true } : {}),
    },
    ...(activeMs !== undefined ? { activeMs } : {}),
    ...(firstAt ? { firstAt } : {}),
    ...(lastAt ? { lastAt } : {}),
    ...(outcome ? { outcome } : {}),
    pipelines,
    runs,
  };
}

/** Every ticket of every listed project, costliest first. */
export function readStats(options: ReadModelOptions = {}): StatsRead {
  // A missing or malformed rules file classifies nothing: every ticket is `other`.
  const config = readJson(uiFile(STATS_CONFIG_FILE, options));
  const rules = parseKindRules(config.status === "ok" ? config.value : undefined);
  const delivery = parseDelivery(config.status === "ok" ? config.value : undefined);
  const projects = readProjects(options).filter((project) => project.found);
  const runs = projectRuns(projects, delivery.steps);

  const byTicket = new Map<string, CollectedRun[]>();
  for (const entry of runs) {
    const key = `${entry.project}/${entry.ticket}`;
    const list = byTicket.get(key) ?? [];
    list.push(entry);
    byTicket.set(key, list);
  }

  const projectsByName = new Map(projects.map((project) => [project.name, project]));
  const tickets = [...byTicket.entries()].map(([key, collected]) =>
    buildTicket(key, collected, rules, delivery, projectsByName),
  );
  tickets.sort((a, b) => (b.cost.usd ?? 0) - (a.cost.usd ?? 0) || a.key.localeCompare(b.key));
  return { tickets };
}
