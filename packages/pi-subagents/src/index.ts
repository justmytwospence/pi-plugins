// pi-subagents: delegate tasks to Pi subagents, each a `pi --mode rpc` child with its own context.
// One tool, `subagent`: run a single task, parallel tasks, or a chain (with `{previous}`), in the
// foreground or async, with fresh or forked context, optionally in a new worktree; then status,
// steer, stop, and result by run id. When the call leaves the agent, model, or effort open, Jev
// (through Pi's own classifier models) judges model capability and effort independently for the
// task. Built-in roles supply fallback baselines; explicit and user-authored agent pins stay fixed.
//
// With pi-bg installed the two work as one (activity.ts): pi-bg's background tasks are a section of
// the subagents panel and are listed in FleetView, and async runs are outside work pi-bg's bg_wait
// can wait on (`subagent:<id>`). Each works alone without the other.
//
// Running children outlive `/reload`: the old runtime parks them and the new one adopts them
// (handoff.ts). Any other session end stops them, after recording that it did.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type AgentBeforeSettleEvent, type BoundaryResult, type ExtensionAPI, type ExtensionContext, type TurnEndEvent, defineTool, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { ACTIVITY_CHANGED, ACTIVITY_GONE, ACTIVITY_HOST, ACTIVITY_SECTION, type ActivityEntry, type ActivitySection, FLEET_HOST_PRIORITY, hostOutranks, readHost } from "./activity.ts";
import { type AgentDef, discoverAgents } from "./agents.ts";
import { MENTION_TYPE, mentionGuidance, subagentAutocomplete } from "./mentions.ts";
import { CACHE_RETENTIONS, type CacheRetention, Child, type ChildState, answerSubagentEnvProbes, isRateLimit, requestSubagentEnv, subagentDepth, type Usage, addUsage, emptyUsage } from "./child.ts";
import { agentDir, loadConfig } from "./config.ts";
import { Conversation, type Message, messageText, readTranscript, transcriptWriter } from "./conversation.ts";
import { type Mode, type OwedResult, type Parcel, type ParkedCall, adopt, isParked, park, sessionKey } from "./handoff.ts";
import { discoverFamily } from "./family-contract.ts";
import { type JevConfig, askJev } from "./jev.ts";
import { SYSTEM1_CHANGED, installSystem1Notifications, notifySystem1Notice, provenanceOf, resolveSystem1Target } from "./system1.ts";
import { runLabel, taskLabel } from "./label.ts";
import { type AvailableModel, type ChoiceSource, DEFAULT_THRESHOLD, DEFAULT_TIER_DESCRIPTIONS, type Given, type Resolved, type Tier, fixedAgentDefaults, pickQuestions, providerTiers, readPicks, resolve, tierProviders } from "./pick.ts";
import { exhaustedProviders } from "./model-families.ts";
import { queryWaterfall } from "./waterfall-contract.ts";
import { REFERENCE_TYPE, type RunRef, compactTranscript, referenceContext, runAutocomplete } from "./references.ts";
import { type Run, type RunLink, displayTokens, relaySystem1Notice, transcriptPath } from "./run.ts";
import { computeStats, formatStats, latestPerRun, readAllRuns, runRecords } from "./stats.ts";
import { clip, recentTexts } from "./transcript.ts";
import { FleetView, SUCCESS_HINT_MS } from "./ui/fleet.ts";
import type { ViewerActions } from "./ui/viewer.ts";
import { elapsedMs, formatCount, formatElapsed, modelSourceMark, shortModel } from "./ui/format.ts";
import { RunsWidget, WIDGET_MODES, type WidgetMode } from "./ui/widget.ts";
import { Block, Row as RowLine, appendReport, glyph, messageView, registerReportRenderer, toneOfTool, type Tone } from "./transcript-style.ts";
import { transcriptCheckpoint } from "./transcript-contract.ts";
import { WORKING_MESSAGE_EVENT } from "./working-message.ts";
import { declareReadOnlyCalls } from "./read-only-call.ts";
import { SUBAGENTS_RUN_CHANNEL, type SubagentsRunRequest } from "./subagents-run-contract.ts";
import { onWebCommand, runsWebView, runWebView, section, table as webTable, text as webText } from "./pifi-web.ts";
import { routedModel } from "./routed-model.ts";

const finalReport = <T extends { details?: object }>(value: T, id: string) =>
  transcriptCheckpoint(value, { id, kind: "report" });

/** How readily the main agent delegates: `economical` (default) or `conservative`. */
export type Delegation = "conservative" | "economical";
export const DELEGATIONS: readonly Delegation[] = ["conservative", "economical"];

export interface SubagentsConfig extends Record<string, unknown> {
  /** `threshold`: how sure Jev must be (0 to 1) to climb to a stronger tier or effort; default 0.5. */
  jev: JevConfig & { threshold: number };
  /** The tool's first prompt guideline: hand settled implementation to cheaper tiers (`economical`, default) or delegate only clear wins (`conservative`). */
  delegation: Delegation;
  /** Legacy tier defaults; only entries matching the parent's provider apply. */
  tiers: Partial<Record<Tier, string>>;
  /** Provider-specific tier defaults, selected using the current parent model. */
  providerTiers: Record<string, Partial<Record<Tier, string>>>;
  tierDescriptions: Record<Tier, string>;
  maxParallel: number;
  concurrency: number;
  /** Which runs the widget above the editor shows: none (default; FleetView below the prompt shows them, as in Claude Code), async ones, or all. */
  widget: WidgetMode;
  /** The list of subagents below the editor that ↓ at an empty prompt moves into. */
  fleetView: boolean;
  /** Levels of subagents below the main session: 2 lets a child start children of its own, 1 does not. */
  maxDepth: number;
  /** Prompt-cache TTL for children: `short` (5 minutes on Anthropic; default), `long` (1 hour) or `inherit` the parent's `PI_CACHE_RETENTION`. */
  childCacheRetention: CacheRetention;
}

export const DEFAULT_CONFIG: SubagentsConfig = {
  jev: { enabled: true, provider: "typesafe", model: "jev-latest", timeoutMs: 3_000, threshold: DEFAULT_THRESHOLD },
  delegation: "economical",
  tiers: {},
  providerTiers: {},
  tierDescriptions: DEFAULT_TIER_DESCRIPTIONS,
  maxParallel: 8,
  concurrency: 4,
  widget: "off",
  fleetView: true,
  maxDepth: 2,
  childCacheRetention: "short",
};

const CONSERVATIVE_GUIDELINE =
  "Prefer direct work for routine investigation, diagnosis, and verification. Do not delegate merely because work is long or multistep, or commission a redundant audit of work you are already doing. Delegate only genuinely independent tasks with a clear payoff or when requested; when delegating report-back work, use headless subagents rather than interactive Herdr sessions.";
const ECONOMICAL_GUIDELINE =
  "Delegate work that can run in parallel, is larger than one context, or is routine with a long tail (a settled change applied across files, tests to a given spec, mechanical refactors, running checks and fixing what fails): give it a precise, self-contained spec and leave model and effort open for task-calibrated selection, then review the result (diff, check output) instead of redoing it. Otherwise keep the work in this session: cheaper subagents trade cost for a few points of pass rate, and a spec about as long as the work, judgment calls, or work that needs this conversation's context belong here. Do not commission redundant audits of work you are already doing; use headless subagents rather than interactive Herdr sessions for report-back work.";
/** The built-in roles, one line each; shared by both delegation settings. */
const ROLES_GUIDELINE =
  "Choosing a role (omit agent to have one picked): explorer for search and tracing; worker for any specified change, edit or check; reviewer for independent review; researcher for web and docs; writer for documentation; planner for design and hard analysis without edits; general only when none of these fits. Built-in role model and effort are fallbacks, not fixed assignments: leave both open to fit the delegated task.";

/** The `subagent` tool's prompt guidelines for a `delegation` setting (anything unknown is the default, economical). */
export function promptGuidelines(delegation: unknown): string[] {
  return [
    delegation === "conservative" ? CONSERVATIVE_GUIDELINE : ECONOMICAL_GUIDELINE,
    ROLES_GUIDELINE,
    "Give each subagent a complete, self-contained task: it cannot see this conversation unless context is fork.",
    "Give each task a short descriptive label; omit it to derive one deterministically from the task.",
    "Use parallel tasks for independent work and a chain when a step needs the previous step's output.",
    "Use worktree only when the user requests a worktree or branch isolation; otherwise ask first. An authorized worktree task remains a headless subagent.",
  ];
}

/**
 * `subagents:role-model`: another extension asks which model and effort a role gets for a parent on
 * `parent` (pi-plan-mode, for the model that implements a handed-off plan). Answered synchronously by
 * setting `reply`, with no Jev call: the role's profile on the parent's provider, else the balanced
 * tier, else the parent's model, as an implicit pick resolves it. With `availableModels`, only
 * requested physical chat models present in the registry may be returned; an empty set denies all.
 */
export const ROLE_MODEL = "subagents:role-model";
/** Notification only: `{ ready: true }` after session startup, `{ ready: false }` on teardown. */
export const ROLE_MODEL_READY = "subagents:role-model-ready";
export interface RoleModelRequest {
  role: string;
  /** `provider/id` */
  parent: string;
  thinking?: string;
  /** Destination for user/project agent and tier discovery; defaults to the live session's cwd. */
  cwd?: string;
  /** Caller's authenticated availability snapshot (e.g. getAvailable()), intersected with the registry. */
  availableModels?: readonly { provider: string; id: string }[];
  reply?: { model: string; thinking: string; source: ChoiceSource["model"]; thinkingPinned?: true };
}
export function roleModel(
  data: unknown,
  agents: readonly AgentDef[],
  config: Pick<SubagentsConfig, "tiers" | "providerTiers" | "tierDescriptions">,
  available: readonly (AvailableModel & { api?: string; type?: string })[],
  fallbackThinking: string,
  exhausted: ReadonlySet<string> = new Set(),
): RoleModelRequest["reply"] | undefined {
  if (!data || typeof data !== "object") return undefined;
  const request = data as Partial<RoleModelRequest>;
  if (request.reply) return undefined;
  if (typeof request.role !== "string" || typeof request.parent !== "string" || !/^[^/]+\/.+/u.test(request.parent)) return undefined;
  if (request.cwd !== undefined && (typeof request.cwd !== "string" || !request.cwd.trim())) return undefined;
  let allowed: Set<string> | undefined;
  // An enabled hybrid family the parent belongs to lets tier models come from its other providers.
  const providers = tierProviders(request.parent, available, exhausted);
  if (request.availableModels !== undefined) {
    if (!Array.isArray(request.availableModels) || !request.availableModels.every((model) =>
      model && typeof model === "object" && typeof model.provider === "string" && model.provider.trim() && !model.provider.includes("/")
      && typeof model.id === "string" && model.id.trim())) return undefined;
    const requested = new Set(request.availableModels.map((model) => `${model.provider}/${model.id}`));
    const provider = request.parent.split("/")[0]!;
    // Ids from a caller do not grant registry membership or supply model capability metadata.
    available = available.filter((model) => providers.includes(model.provider) && model.api !== "pi-virtual"
      && (model.type === undefined || model.type === "chat") && requested.has(`${model.provider}/${model.id}`));
    if (!available.length) return undefined;
    allowed = new Set(available.map((model) => `${model.provider}/${model.id}`));
    // An unavailable file default must not hide a usable tier/parent. Profile-family fallback
    // remains agentDefaults' job; configured tiers are filtered before provider presets apply.
    const inRegistry = (model: string) => allowed!.has(model);
    agents = agents.map((agent) => agent.model && !inRegistry(agent.model) ? { ...agent, model: undefined } : agent);
    const tiersInRegistry = (tiers: Partial<Record<Tier, string>>) =>
      Object.fromEntries(Object.entries(tiers).filter(([, model]) => inRegistry(model)));
    config = { ...config, tiers: tiersInRegistry(config.tiers), providerTiers: {
      [provider]: tiersInRegistry(config.providerTiers[provider] ?? {}),
    } };
  }
  const tiers = { models: providerTiers(request.parent, config.tiers, config.providerTiers, available, exhausted), descriptions: config.tierDescriptions, providers };
  const thinking = request.thinking || fallbackThinking;
  const resolved = resolve({ agent: request.role }, agents, undefined, tiers, { model: request.parent, thinking }, { available, selectSingleTier: false, exhausted });
  if ("error" in resolved || !resolved.model || (allowed && !allowed.has(resolved.model))) return undefined;
  const fixed = fixedAgentDefaults(agents.find((agent) => agent.name === request.role), request.parent, available, exhausted);
  return { model: resolved.model, thinking: resolved.thinking, source: resolved.source.model, ...(fixed.thinking ? { thinkingPinned: true as const } : {}) };
}

const MAX_LINES = 2_000;
const MAX_BYTES = 50 * 1024;
const RUN_ENTRY = "subagents:run";

const TaskItem = Type.Object({
  agent: Type.Optional(Type.String({ description: "Agent name; omit to let it be chosen automatically" })),
  task: Type.String({ description: "The complete, self-contained task" }),
  label: Type.Optional(Type.String({ description: "Short task name for lists and headings; omit to derive from the task" })),
  cwd: Type.Optional(Type.String({ description: "Working directory for this task" })),
  model: Type.Optional(Type.String({ description: "provider/model. Leave empty for task-calibrated capability selection; built-in roles supply fallbacks. Specify to override deliberately, including across providers" })),
  thinking: Type.Optional(Type.String({ description: "off|minimal|low|medium|high|xhigh|max. Leave empty for independent task-calibrated effort selection; specify to override deliberately" })),
});

const Params = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal("run"), Type.Literal("status"), Type.Literal("steer"), Type.Literal("stop"), Type.Literal("result"), Type.Literal("resume")], {
      description: "run (default), status, steer, stop, result, or resume",
    }),
  ),
  agent: Type.Optional(Type.String({ description: "Agent for a single task; omit to let it be chosen automatically" })),
  task: Type.Optional(Type.String({ description: "A single task" })),
  label: Type.Optional(Type.String({ description: "Short name for a single task; omit to derive from the task" })),
  tasks: Type.Optional(Type.Array(TaskItem, { description: "Parallel tasks (up to 8, 4 at a time)" })),
  chain: Type.Optional(Type.Array(TaskItem, { description: "Sequential steps; {previous} in a task is replaced by the previous step's output" })),
  async: Type.Optional(Type.Boolean({ description: "Return at once and deliver results as messages when done (default false)" })),
  context: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("fork")], { description: "fresh (default) or fork this conversation" })),
  worktree: Type.Optional(Type.Boolean({ description: "Run each task in a new git worktree, only when the user requests a worktree or branch isolation; otherwise ask (default false)" })),
  cwd: Type.Optional(Type.String({ description: "Working directory (default: the session's)" })),
  model: Type.Optional(Type.String({ description: "provider/model. Leave empty for task-calibrated capability selection; built-in roles supply fallbacks. Specify to override deliberately, including across providers" })),
  thinking: Type.Optional(Type.String({ description: "off|minimal|low|medium|high|xhigh|max. Leave empty for independent task-calibrated effort selection; specify to override deliberately" })),
  id: Type.Optional(Type.String({ description: "Run id (or prefix) for status, steer, stop, result, resume" })),
  message: Type.Optional(Type.String({ description: "Steering message for steer" })),
});

type Item = { agent?: string; task: string; label?: string; cwd?: string; model?: string; thinking?: string };

export interface RunView {
  id: string;
  familyId?: string;
  agentId?: string;
  agent: string;
  task: string;
  label?: string;
  model: string;
  thinking: string;
  byJev: Resolved["byJev"];
  /** Actual classifier target; absent on old records or deterministic fallback. */
  classifier?: Resolved["classifier"];
  /** Where the model and thinking came from; absent on records from before it was kept. */
  source?: ChoiceSource;
  /** Why a tier changed or the parent model was inherited. */
  note?: string;
  status: ChildState["status"];
  /** Native child history, when Pi reported its session path. */
  sessionFile?: string;
  activity?: string;
  turns: number;
  tokens: number;
  cost: number;
  seconds: number;
  error?: string;
  output?: string;
}

interface Details {
  mode: Mode;
  runs: RunView[];
}

/** A tool call whose outcome is still owed: what a `/reload` parks for the next runtime. */
interface ActiveCall {
  /** Correlates a foreground wait with Pi's tool lifecycle, including nested tool calls. */
  toolCallId?: string;
  mode: Mode;
  /** Its runs so far, ended or running. */
  runs: Run[];
  /** Its tasks that have not started yet. */
  notStarted: () => number;
  /** True only while main awaits this foreground call. */
  foreground?: () => boolean;
  /** The session is reloading: the runs go on without this call (a foreground call returns at once). */
  park: () => void;
  /** Ends the call's herdr:background hold while this runtime can still say so. */
  release?: () => void;
}

/** The error a run stopped by a session end is recorded with, by `session_shutdown` reason. */
const SHUTDOWN_ERRORS: Record<string, string> = {
  new: "stopped: session replaced (/new)",
  resume: "stopped: session replaced (/resume)",
  fork: "stopped: session replaced (/fork)",
  quit: "stopped: pi quit",
  reload: "stopped: the session reloaded",
};

function view(run: Run, withOutput = false): RunView {
  const s = run.state;
  return {
    id: run.id,
    ...(run.familyId ? { familyId: run.familyId } : {}),
    ...(run.agentId ? { agentId: run.agentId } : {}),
    agent: run.agent,
    task: run.task,
    label: runLabel(run),
    model: s.model ?? run.model,
    thinking: run.thinking,
    byJev: run.byJev,
    ...(run.classifier ? { classifier: run.classifier } : {}),
    ...(run.source ? { source: run.source } : {}),
    ...(run.note ? { note: run.note } : {}),
    status: s.status,
    ...(s.sessionFile ? { sessionFile: s.sessionFile } : {}),
    ...(s.activity ? { activity: s.activity } : {}),
    turns: s.turns,
    tokens: displayTokens(s.usage),
    cost: s.usage.cost.total,
    seconds: Math.round(((s.endedAt ?? Date.now()) - s.startedAt) / 1000),
    ...(s.error ? { error: clip(s.error, 400) } : {}),
    ...(withOutput && s.output ? { output: clip(s.output, 2_000) } : {}),
  };
}

/** A run record as saved in the session; `cwd` is missing from records of earlier versions. */
type RecordedRun = RunView & { outputPath: string; async: boolean; cwd?: string };

/**
 * A recorded status as it stands: a record still saying running whose run no runtime owns (not
 * live, not parked for a reload) is lost, its process gone without a final record.
 */
export function recordedStatus(v: Pick<RunView, "id" | "status">): RunView["status"] {
  return v.status === "running" && !isParked(v.id) ? "lost" : v.status;
}

/** A run known only from its record: its saved conversation, or else its task and output. */
export function recordedRun(v: RecordedRun): Run {
  let messages: Message[] | undefined = readTranscript(transcriptPath(v.outputPath));
  if (!messages?.length) {
    let output = v.output ?? "";
    try {
      output = readFileSync(v.outputPath, "utf8");
    } catch {
      // Only the record is left.
    }
    messages = [{ role: "user", content: [{ type: "text", text: v.task }] }, ...(output ? [{ role: "assistant", content: [{ type: "text" as const, text: output }] }] : [])];
  }
  const usage = emptyUsage();
  usage.input = v.tokens ?? 0;
  usage.cost.total = v.cost ?? 0;
  return {
    id: v.id,
    ...(v.familyId ? { familyId: v.familyId } : {}),
    ...(v.agentId ? { agentId: v.agentId } : {}),
    agent: v.agent,
    task: v.task,
    label: runLabel(v),
    model: v.model,
    thinking: v.thinking,
    byJev: v.byJev ?? { agent: false, model: false, thinking: false },
    ...(v.classifier ? { classifier: v.classifier } : {}),
    ...(v.source ? { source: v.source } : {}),
    ...(typeof v.note === "string" && v.note ? { note: v.note } : {}),
    cwd: v.cwd ?? "",
    async: Boolean(v.async),
    state: { status: recordedStatus(v), output: "", usage, turns: v.turns ?? 0, startedAt: 0, endedAt: (v.seconds ?? 0) * 1000, ...(v.sessionFile ? { sessionFile: v.sessionFile } : {}), ...(v.error ? { error: v.error } : {}) },
    conversation: Conversation.from(messages),
    outputPath: v.outputPath,
  };
}

/** Cut to 2,000 lines or 50 KB, keeping the start; say where the rest is. */
export function truncateOutput(text: string, fullPath: string): string {
  let lines = text.split("\n");
  let cut = false;
  if (lines.length > MAX_LINES) {
    lines = lines.slice(0, MAX_LINES);
    cut = true;
  }
  let out = lines.join("\n");
  if (Buffer.byteLength(out) > MAX_BYTES) {
    out = Buffer.from(out).subarray(0, MAX_BYTES).toString().replace(/\uFFFD$/u, "");
    cut = true;
  }
  return cut ? `${out}\n\n[Output truncated. Full output: ${fullPath}]` : out;
}

export const RESUME_HEADING = "You were interrupted before finishing. What you already did:";
export const RESUME_FOOTER = "Check the working tree and current state before redoing anything; continue from where you left off.";

/** The task of a run that continues an interrupted one: its task, then what it did (a compact transcript). */
export function resumeTask(task: string, messages: readonly Message[]): string {
  const done = compactTranscript(messages, task);
  return `${task}\n\n${RESUME_HEADING}\n\n${done || "(nothing was recorded)"}\n\n${RESUME_FOOTER}`;
}

/** A run's final reply: its saved output, else what it holds in memory, else its conversation's last assistant text. */
export function savedOutput(run: Run): string {
  try {
    return readFileSync(run.outputPath, "utf8");
  } catch {
    // Still running, or it never finished.
  }
  if (run.state.output) return run.state.output;
  const messages = run.conversation.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Message;
    const text = m.role === "assistant" ? messageText(m).trim() : "";
    if (text) return text;
  }
  return "";
}

/** Whether a run can be resumed: stopped, lost, or failed on the account's rate limit. */
export function resumable(state: Pick<ChildState, "status" | "error">): boolean {
  return state.status === "stopped" || state.status === "lost" || (state.status === "failed" && isRateLimit(state.error));
}

/** The hint a refused steer or stop ends with. */
const resumeHint = (run: Run): string => (resumable(run.state) ? ` action=resume with id ${run.id} continues it in a new run.` : "");

/** Why a run this runtime does not hold cannot be steered or stopped. */
const notRunningHere = (run: Run): Error => new Error(`Run ${run.id} is not running in this session (${run.state.status}); its record can be read with status or result.${resumeHint(run)}`);

/** Sends a running run a message (the tool's and `/subagents steer`). Throws why it cannot. */
function steerRun(run: Run, message: string | undefined): void {
  if (!message?.trim()) throw new Error("steer needs `message`.");
  if (!run.child?.steer(message)) throw new Error(`Run ${run.id} is ${run.state.status}; only running runs can be steered.${resumeHint(run)}`);
}

/** The call that continues a stopped or lost run as a new one: same agent, model, thinking and folder. */
function resumeCall(old: Run) {
  if (old.child && old.state.status === "running") throw new Error(`Run ${old.id} is still running; steer it instead.`);
  if (!resumable(old.state)) throw new Error(`Run ${old.id} is ${old.state.status}; only a stopped or lost run can be resumed (or one that failed on the rate limit).`);
  return {
    action: "run",
    task: resumeTask(old.task, old.conversation.messages),
    label: `${runLabel(old).replace(/ \(resumed\)$/u, "")} (resumed)`,
    agent: old.agent,
    model: old.model,
    thinking: old.thinking,
    ...(old.cwd ? { cwd: old.cwd } : {}),
    async: old.async,
  };
}

/** How much of a running run's transcript, and of an ended run's reply, its web view shows. */
const VIEW_LOG_CHARS = 6_000;
const VIEW_RESULT_CHARS = 12_000;

/** Whether a subagent call only reads: action=status or result (run is the default action). */
export function subagentCallReadOnly(input: Record<string, unknown>): boolean {
  return input.action === "status" || input.action === "result";
}

/** What `result` and `status` add for a run that did not finish. */
function interruptedNote(run: Run): string | undefined {
  const s = run.state;
  if (s.status === "failed" && isRateLimit(s.error)) return `[Failed: the account's rate limit was reached (Pi already retried). Do not retry at once: after the usage window resets, action=resume with id ${run.id} continues it.]`;
  if (s.status === "stopped") return `[Stopped before it finished${s.error ? ` (${clip(s.error, 200)})` : ""}; the output may be partial. action=resume with id ${run.id} continues it.]`;
  if (s.status === "lost") return `[Lost: its pi process ended without recording how the run ended, so it stopped unfinished; the output may be partial. action=resume with id ${run.id} continues it.]`;
  return undefined;
}

function shortId() {
  return Math.random().toString(36).slice(2, 8);
}

function slug(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 24) || "task";
}

export default function subagents(pi: ExtensionAPI) {
  installSystem1Notifications(pi);
  /** Providers the waterfall reports out of quota; empty without pi-model-waterfall or on any failure. */
  const quotaExhausted = (): Set<string> => {
    try {
      return exhaustedProviders(queryWaterfall(pi.events)?.rungs);
    } catch {
      return new Set();
    }
  };
  // Observation is installed by the explicit family extension, not this tool's depth-limited
  // runtime. Keep the propagation contract available even when delegation is disabled.
  answerSubagentEnvProbes(pi.events);
  // At the deepest level allowed, a subagent gets no subagent tool, so nesting cannot run away.
  const initial = loadConfig("pi-subagents", DEFAULT_CONFIG, process.cwd());
  if (subagentDepth() >= initial.maxDepth) return;
  const runs = new Map<string, Run>();
  let config: SubagentsConfig = initial;
  let selectionKey = resolveSystem1Target(config.jev).key;
  let selectionGeneration = 0;
  const pendingPicks = new Set<AbortController>();
  const invalidatePicks = () => {
    selectionKey = resolveSystem1Target(config.jev).key;
    selectionGeneration++;
    for (const controller of pendingPicks) controller.abort();
    pendingPicks.clear();
  };
  // Correct even without pi-system1's watcher: reread the effective target at every pick/use.
  const currentSelection = () => {
    const key = resolveSystem1Target(config.jev).key;
    if (key !== selectionKey) invalidatePicks();
    return selectionKey;
  };
  pi.events.on(SYSTEM1_CHANGED, () => { currentSelection(); });
  const pickedTargets = new WeakMap<Resolved, { key: string; generation: number; fallback: Resolved }>();
  const currentPick = (resolved: Resolved): Resolved => {
    const key = currentSelection();
    const pick = pickedTargets.get(resolved);
    return pick && (pick.key !== key || pick.generation !== selectionGeneration) ? pick.fallback : resolved;
  };
  let backgroundCount = 0;
  /** Numbers each async call's herdr:background hold. */
  let holdCount = 0;
  /** A hold on the herdr channel and its PiFi-neutral `agent:` twin, same payload. */
  const emitHold = (channel: "herdr:background" | "herdr:waiting", data: unknown) => {
    pi.events.emit(channel, data);
    pi.events.emit(channel.replace("herdr:", "agent:"), data);
  };
  /** Tasks waiting for a free slot (parallel) or their turn (chain), by sync/async. */
  const queued = { async: 0, sync: 0 };
  /** Independent calls still planning, before their tasks enter the queued roster. */
  const preparing = new Set<object>();
  /** For each foreground run: move its whole call to the background. */
  const detachers = new Map<string, () => void>();
  /** Calls whose outcome is still owed (handoff.ts parks them at a reload). */
  const activeCalls = new Set<ActiveCall>();
  const executingTools = new Map<string, { name: string; parent?: string }>();

  const widgetMode = (): WidgetMode => (WIDGET_MODES.includes(config.widget) ? config.widget : "off");
  /** Other extensions' sources whose pills end FleetView (pi-bg's tasks), while we host them. */
  const sections = new Map<string, ActivitySection>();
  let hosting = false;
  /** Our identity as a host (activity.ts): the list under the prompt, which outranks the pill host. */
  const me = { host: "subagents", priority: FLEET_HOST_PRIORITY };
  /** Hosts that outrank us and are present (none in this suite; the rule is still honored). */
  const yieldedTo = new Set<string>();
  const hostedSections = () => [...sections.values()];
  /** When the user last sent a message: failed and stopped runs that ended before it leave the views. */
  let dismissedAt = 0;
  /** Runs dismissed with `x` (in FleetView or pi-bg's dialog). */
  const dismissed = new Set<string>();
  const widget = new RunsWidget({
    runs: () => [...runs.values()],
    queued: (mode) => queued.async + (mode === "all" ? queued.sync : 0),
    mode: widgetMode,
    dismissedAt: () => dismissedAt,
    open: (runId) => {
      const ui = boundUI;
      const run = runs.get(runId);
      if (ui && run) void fleet.show(ui, run).catch(() => undefined);
    },
  });
  /** Steer and stop for the viewer; only a live child takes either. */
  const viewerActions = (run: Run, ui: Pick<ExtensionContext["ui"], "notify">): ViewerActions => ({
    steer: (message) => run.child?.steer(message) ?? false,
    background: () => detachers.get(run.id)?.(),
    canBackground: () => detachers.has(run.id),
    stop: () => {
      run.child?.stop();
      ui.notify(`Stopping subagent ${runLabel(run)} · ${run.agent} (${run.id}).`, "info");
    },
    // The composer asks for the suite's editor (pi-vim's) through the bus, falling back to pi's input.
    events: { emit: (channel, data) => safely(() => pi.events.emit(channel, data)) },
  });
  let boundUI: ExtensionContext["ui"] | undefined;
  const fleet = new FleetView({
    family: () => discoverFamily(pi.events),
    runs: () => [...runs.values()],
    enabled: () => config.fleetView !== false,
    onAvailability: () => scheduleAutoView(),
    onReturnMain: (runId) => {
      autoDismissed.add(runId);
      if (autoViewing === runId) autoViewing = undefined;
    },
    actions: (run) => viewerActions(run, boundUI ?? { notify: () => undefined }),
    sections: hostedSections,
    dismissedAt: () => dismissedAt,
    dismissed: () => dismissed,
    dismiss: (runId) => {
      dismissed.add(runId);
      refreshUI();
    },
    // A subagent's session view draws main's footer and editor for the child.
    contextWindow: (model) => {
      const slash = model.indexOf("/");
      if (slash <= 0 || !sessionCtx) return undefined;
      try {
        return sessionCtx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1))?.contextWindow;
      } catch {
        return undefined;
      }
    },
    settings: () => {
      try {
        const s = pi.getSettings() as { hideThinkingBlock?: unknown; editorPaddingX?: unknown };
        return { hideThinkingBlock: s.hideThinkingBlock === true, editorPaddingX: Math.max(0, Math.min(3, Math.floor(Number(s.editorPaddingX) || 0))) };
      } catch {
        return {};
      }
    },
    // Claude Code: a background subagent that succeeds leaves the panel at once, with this for 30 s.
    note: (now) => {
      const latest = Math.max(0, ...[...runs.values()].filter((r) => r.async && r.state.status === "done").map((r) => r.state.endedAt ?? 0));
      if (!latest || now - latest >= SUCCESS_HINT_MS) return undefined;
      return `${sections.has("bg") ? "/tasks" : "/subagents"} to see subagents`;
    },
  });
  // The user's next message dismisses failures and stops they have had a chance to see.
  pi.on("input", (event) => {
    if ((event as { source?: string }).source !== "interactive") return;
    dismissedAt = Date.now();
    refreshUI();
  });

  /** Our runs as a source for pi-bg's background-tasks dialog (activity.ts). */
  const runStatus = (r: Run): ActivityEntry["status"] =>
    r.state.status === "running" ? "running" : r.state.status === "done" ? "done" : r.state.status === "stopped" || r.state.status === "lost" ? "stopped" : "failed";
  const ownSource: ActivitySection = {
    id: "subagents",
    title: "subagents",
    noun: "agent",
    entries: (now) => {
      const all = [...runs.values()].filter((r) => !dismissed.has(r.id));
      const running = all.filter((r) => r.state.status === "running").sort((a, b) => a.state.startedAt - b.state.startedAt);
      const ended = all.filter((r) => r.state.status !== "running").sort((a, b) => (b.state.endedAt ?? 0) - (a.state.endedAt ?? 0));
      return [...running, ...ended].map((r) => ({
        key: r.id,
        label: runLabel(r),
        detail: r.agent,
        status: runStatus(r),
        stats: `${r.state.status === "running" ? "" : `${r.state.status} · `}${formatElapsed(elapsedMs(r, now))} · ↓ ${formatCount(displayTokens(r.state.usage))} tokens`,
        startedAt: r.state.startedAt,
        ...(r.state.endedAt ? { endedAt: r.state.endedAt } : {}),
      }));
    },
    open: (key, ui) => {
      const run = runs.get(key);
      const u = ui as ExtensionContext["ui"];
      return run ? fleet.show(u, run) : Promise.resolve();
    },
    stop: (key) => runs.get(key)?.child?.stop(),
    dismiss: (key) => {
      dismissed.add(key);
      refreshUI();
    },
  };

  /** Show a source's pill at the end of FleetView, if we host (an interactive session with FleetView on, outranked by no one). */
  const accept = (section: ActivitySection) => {
    if (!hosting || yieldedTo.size > 0 || section.id === ownSource.id) return;
    const previous = sections.get(section.id);
    // The same source offered again (it re-offers when a host announces itself) is already shown.
    if (previous === section) return;
    previous?.setHosted?.(false, me.host);
    sections.set(section.id, section);
    section.setHosted?.(true, me.host);
    refreshUI();
  };
  /** Let every hosted source go (it draws its own pill again, or a lesser host counts it). */
  const releaseSections = () => {
    for (const section of sections.values()) {
      try {
        section.setHosted?.(false, me.host);
      } catch {
        // Its session may already be gone.
      }
    }
    sections.clear();
  };
  const stopHosting = () => {
    hosting = false;
    yieldedTo.clear();
    releaseSections();
  };
  /** Announce ourselves: sources offer themselves again, lesser hosts yield. */
  const announce = () => {
    if (hosting && yieldedTo.size === 0) safely(() => pi.events.emit(ACTIVITY_HOST, { ...me }));
  };
  pi.events.on(ACTIVITY_SECTION, (data) => {
    const section = (data as { section?: ActivitySection } | undefined)?.section;
    if (section && typeof section.pill === "function" && typeof section.setHosted === "function") accept(section);
  });
  pi.events.on(ACTIVITY_HOST, (data) => {
    const other = readHost(data);
    if (other.host === me.host || !hosting) return;
    if (hostOutranks(other, me)) {
      // A greater host (none in this suite) takes the pills: we let ours go until it is gone.
      yieldedTo.add(other.host);
      releaseSections();
      refreshUI();
    } else {
      // A lesser host (pi-bg's pill) announcing itself: it yields once it hears from us.
      announce();
    }
  });
  pi.events.on("activity:prompt-tab", (data) => {
    const request = data as { handled?: boolean; phase?: string } | undefined;
    if (request && !request.handled && hosting && yieldedTo.size === 0) request.handled = fleet.tab(request.phase === "active");
  });
  pi.events.on(ACTIVITY_CHANGED, (data) => {
    if (sections.has((data as { id?: string } | undefined)?.id ?? "")) refreshUI();
  });
  pi.events.on(ACTIVITY_GONE, (data) => {
    const id = (data as { id?: string } | undefined)?.id ?? "";
    if (sections.delete(id)) refreshUI();
    // A greater host left: we host again, and say so.
    if (yieldedTo.delete(id)) announce();
  });
  /**
   * Whether this runtime's session is live. After `session_shutdown` (a reload, /new, /resume) pi
   * marks the runtime stale and every pi.* call throws; a child that ends later must not call it,
   * or the unhandled rejection takes pi down.
   */
  let live = false;
  let lifetime = new AbortController();
  let sessionCtx: ExtensionContext | undefined;
  let boundSessionKey: string | undefined;
  const safely = (fn: () => void) => {
    if (!live) return;
    try {
      fn();
    } catch {
      // The runtime went stale between the check and the call.
    }
  };
  pi.events.on(ROLE_MODEL, (data) => {
    const ctx = sessionCtx;
    const owner = lifetime.signal;
    if (!live || !ctx || owner.aborted) return;
    const cwd = (data as Partial<RoleModelRequest> | undefined)?.cwd;
    if (cwd !== undefined && (typeof cwd !== "string" || !cwd.trim())) return;
    const destination = cwd === undefined ? ctx.cwd : path.resolve(ctx.cwd, cwd);
    const roleConfig = cwd === undefined ? config : loadConfig("pi-subagents", DEFAULT_CONFIG, destination);
    const reply = roleModel(data, discoverAgents(destination), roleConfig, ctx.modelRegistry?.getAll?.() ?? [], pi.getThinkingLevel(), quotaExhausted());
    if (reply && live && !owner.aborted && sessionCtx === ctx) (data as RoleModelRequest).reply = reply;
  });
  /**
   * Results owed to the agent. While it works they join the run at the end of its current turn
   * (deliverAtBoundary), so its next request has them; while pi is idle they are sent quietly. Never
   * queued as a follow-up: Esc drops those. Several that pile up go out as one message.
   */
  const consumedResults = new Set<string>();
  const owedResults: OwedResult[] = [];
  /** Completed call membership survives quiet transcript delivery for later explicit reads. */
  const completedCalls = new Map<string, OwedResult>();
  /** Async calls whose result is still owed (call id to label): what a turn's end waits for when pi-bg is absent. */
  const pendingCalls = new Map<string, string>();
  /** Calls whose result pi-bg's turn-end wait delivered (bg:external-consumed). */
  const consumedCalls = new Set<string>();
  let settleWaiting = false;
  let indicatorRaised = false;
  /** Set while a session starts with adopted runs: their results wait until it has (pi-bg does the same). */
  let holdFlush = false;
  const callLabel = (mode: string, labels: string[]) => (labels.length === 1 ? `subagent "${clip(labels[0] as string, 40)}"` : `${labels.length || 1} subagents (${mode})`);
  /** One async call as outside work pi-bg's turn-end wait takes (`settle`); nothing listens without pi-bg. */
  const callExternal = (id: string, label: string, state: "running" | "done" | "failed", result?: string) =>
    safely(() => pi.events.emit("bg:external", { id, label, state, settle: true, ...(result !== undefined ? { summary: state, result } : {}) }));
  const deliverResult = (content: string, details?: unknown, runs?: Run[], mode?: Details["mode"], note?: string, callId?: string) => {
    if (!live || (callId && consumedCalls.has(callId))) return;
    const item = { content, details, runs, mode, ...(note ? { note } : {}), ...(callId ? { callId } : {}) };
    if (callId) completedCalls.set(callId, item);
    owedResults.push(item);
    flushResults(sessionCtx);
  };
  /** Finished, unread members of background parallel calls that still have others to run; a chain is one result. */
  const readyParallelResults = (): OwedResult[] =>
    [...activeCalls].flatMap((active) => {
      if (active.mode !== "parallel" || active.foreground?.()) return [];
      // `child` goes once the run's output is written.
      const ready = active.runs.filter((run) => run.async && !run.child && run.state.status !== "running" && !consumedResults.has(run.id));
      return ready.length ? [{ content: "", details: undefined, runs: ready, mode: active.mode }] : [];
    });
  /** Takes the unread owed results, and `partials` of calls still running, as one `subagent-result` message, marking their runs read. */
  const takeOwed = (consume = true, partials: OwedResult[] = []) => {
    const items = [...owedResults.splice(0), ...partials].flatMap((item) => {
      if (!item.runs) return [item];
      const unread = item.runs.filter((run) => !consumedResults.has(run.id));
      if (!unread.length && !item.note) return [];
      const content = [unread.length ? `${finishedHeadline(item.mode, unread)}\n\n${unread.map(resultText).join("\n\n---\n\n")}` : undefined, item.note].filter(Boolean).join("\n\n");
      return [{ ...item, runs: unread, content, details: { mode: item.mode, runs: unread.map((run) => view(run, true)) } }];
    });
    if (!items.length) return undefined;
    if (consume) for (const item of items) {
      for (const run of item.runs ?? []) consumedResults.add(run.id);
      if (item.callId) safely(() => pi.events.emit("bg:external-consumed", { id: item.callId }));
      // A partial: its call is still owed, so only its members are acknowledged.
      else for (const run of item.runs ?? []) safely(() => pi.events.emit("bg:external-consumed", { id: `subagent:${run.id}` }));
    }
    return finalReport({ customType: "subagent-result", content: items.map((i) => i.content).join("\n\n---\n\n"), display: true, details: (items.length === 1 ? items[0]?.details : { batches: items.map((i) => i.details) }) as object | undefined }, randomUUID());
  };
  /** Whether results may go to `c`: this runtime is live, still on its own session, and done adopting. */
  const canDeliver = (c: ExtensionContext | undefined): boolean =>
    Boolean(live && c && sessionCtx && !holdFlush && sessionKey(c.sessionManager) === boundSessionKey && sessionKey(sessionCtx.sessionManager) === boundSessionKey);
  /** Adds every result ready now to the run, for the agent's next request. */
  const deliverAtBoundary = (event: TurnEndEvent | AgentBeforeSettleEvent, c: ExtensionContext): BoundaryResult => {
    if (!canDeliver(c) || event.outcome !== "completed" || c.signal?.aborted) return {};
    const ready = takeOwed(true, readyParallelResults());
    return ready ? { entries: [...event.entries, { type: "custom_message" as const, ...ready }], continue: true } : {};
  };
  const flushResults = (c: ExtensionContext | undefined) => {
    if (!canDeliver(c) || !owedResults.length || c?.isIdle?.() === false) return;
    const message = takeOwed(false);
    if (message) safely(() => pi.sendMessage(message, { triggerTurn: false }));
  };
  const lowerIndicator = (c: ExtensionContext) => {
    if (!indicatorRaised) return;
    indicatorRaised = false;
    try {
      c.ui.setWorkingVisible?.(false);
      c.ui.setWorkingVisible?.(true);
    } catch {
      // UI gone.
    }
  };
  pi.on("turn_start", () => {
    indicatorRaised = false;
  });
  // Between two requests of a long run too, not only when it ends: a result must never wait hours for that.
  pi.on("turn_end", deliverAtBoundary);
  /**
   * The run ends with results owed or async calls running. A result already due goes into this run.
   * With nothing due and pi-bg absent, the turn stays open until a result arrives (so Herdr, tmux and
   * Pi keep showing it working); pi-bg, when loaded, does that wait for `settle` outside work itself.
   * Typing, a queued message or Esc ends the wait; the result then arrives as a message.
   */
  pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent, c: ExtensionContext): Promise<BoundaryResult> => {
    const due = deliverAtBoundary(event, c);
    if (due.continue) return due;
    if (!live || settleWaiting || holdFlush || c.mode !== "tui" || !c.hasUI || event.outcome !== "completed" || c.hasPendingMessages()) return {};
    if (event.continue || hasBg() || !pendingCalls.size) return {};
    const owner = lifetime.signal;
    const id = `subagents-wait/${randomUUID()}`;
    const labels = () => [...pendingCalls.values()].join(" · ");
    let sentLabels: string | undefined;
    let ticker: ReturnType<typeof setInterval> | undefined;
    let off: (() => void) | undefined;
    const set = () => {
      const message = `Waiting on ${labels()}…`;
      try {
        c.ui.setWorkingMessage?.(message);
      } catch {
        // UI gone.
      }
      safely(() => pi.events.emit(WORKING_MESSAGE_EVENT, { owner: id, message }));
      const names = labels();
      if (names !== sentLabels) {
        sentLabels = names;
        safely(() => emitHold("herdr:waiting", { active: true, label: names, id }));
      }
    };
    let reason: "done" | "message" | "aborted";
    settleWaiting = true;
    try {
      set();
      try {
        c.ui.setWorkingVisible?.(true);
        indicatorRaised = true;
      } catch {
        // No indicator to raise: the message still reaches the footer's channel.
      }
      reason = await new Promise<"done" | "message" | "aborted">((resolve) => {
        let ticks = 0;
        ticker = setInterval(() => {
          try {
            if (owner.aborted) return resolve("aborted");
            if (c.hasPendingMessages()) return resolve("message");
            if (owedResults.length || !pendingCalls.size) return resolve("done");
            if (++ticks % 4 === 0) set();
          } catch {
            resolve("aborted");
          }
        }, 250);
        try {
          off = c.ui.onTerminalInput?.((data) => {
            if (data === "\x1b") resolve("aborted");
            return undefined;
          });
        } catch {
          // No terminal input hook: typing still interrupts.
        }
      });
    } finally {
      if (ticker) clearInterval(ticker);
      off?.();
      settleWaiting = false;
      try {
        c.ui.setWorkingMessage?.(undefined);
      } catch {
        // UI gone.
      }
      safely(() => pi.events.emit(WORKING_MESSAGE_EVENT, { owner: id }));
      if (sentLabels !== undefined) safely(() => emitHold("herdr:waiting", { active: false, id }));
    }
    if (reason !== "done" || owner.aborted) return {};
    return deliverAtBoundary(event, c);
  });
  pi.on("agent_settled", (_event, c) => {
    setMainRequestActive(false);
    lowerIndicator(c);
    flushResults(c);
    scheduleAutoView();
  });
  const refreshOwedExternal = (id: string) => {
    for (const item of completedCalls.values()) {
      if (!item.callId || !item.runs?.some((run) => run.id === id)) continue;
      const unread = item.runs.filter((run) => !consumedResults.has(run.id));
      const text = [unread.length ? `${finishedHeadline(item.mode, unread)}\n\n${unread.map(resultText).join("\n\n---\n\n")}` : undefined, item.note].filter(Boolean).join("\n\n") || undefined;
      callExternal(item.callId, callLabel(item.mode ?? "single", item.runs.map(runLabel)), item.runs.every((run) => run.state.status === "done") ? "done" : "failed", text);
      if (!text) completedCalls.delete(item.callId);
    }
  };
  pi.events.on("bg:external-consumed", (data) => {
    const id = (data as { id?: unknown } | undefined)?.id;
    if (typeof id === "string" && id.startsWith("subagent-call:")) {
      consumedCalls.add(id);
      const members = completedCalls.get(id)?.runs ?? [];
      completedCalls.delete(id);
      for (const run of members) {
        consumedResults.add(run.id);
        safely(() => pi.events.emit("bg:external-consumed", { id: `subagent:${run.id}` }));
      }
      for (let i = owedResults.length - 1; i >= 0; i--) {
        const item = owedResults[i] as OwedResult;
        if (item.callId !== id) continue;
        for (const run of item.runs ?? []) consumedResults.add(run.id);
        owedResults.splice(i, 1);
      }
      return;
    }
    if (typeof id !== "string" || !id.startsWith("subagent:")) return;
    const run = runs.get(id.slice("subagent:".length));
    if (run && run.state.status !== "running") {
      consumedResults.add(run.id);
      refreshOwedExternal(run.id);
    }
  });

  /** Async runs as outside work pi-bg's bg_wait can wait on; nothing listens without pi-bg. */
  const external = (run: Run, chain?: { step: number; of: number }) => {
    const done = run.state.status !== "running";
    const elapsed = Math.round(((run.state.endedAt ?? Date.now()) - run.state.startedAt) / 1000);
    // A chain's result message comes only after its last step.
    const after =
      chain && chain.step < chain.of ? `; step ${chain.step} of ${chain.of} in a chain, which goes on (its result arrives after the last step)` : "; its result arrives as a message";
    safely(() =>
      pi.events.emit("bg:external", {
        id: `subagent:${run.id}`,
        label: `${runLabel(run)} · ${run.agent}`,
        state: !done ? "running" : run.state.status === "done" ? "done" : "failed",
        ...(done ? { summary: `${run.state.status} after ${elapsed}s${chain && chain.step < chain.of ? after : ""}`, ...(!consumedResults.has(run.id) ? { result: resultText(run) } : {}) } : {}),
      }),
    );
  };
  /** Whether pi-bg is loaded (it answers bg:probe). */
  const hasBg = () => {
    let yes = false;
    pi.events.emit("bg:probe", { reply: () => (yes = true) });
    return yes;
  };
  const bindUI = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    boundUI = ctx.ui;
    widget.setUI(ctx.ui);
    fleet.setUI(ctx.ui);
    scheduleAutoView();
  };
  const refreshUI = () => {
    widget.update();
    fleet.update();
  };

  /** Coalesce roster transitions; never infer main's state from child output or a timer. */
  const waitingHolds = new Set<string>();
  // A nested wait may outlive the tool that started it. Such a hold must never hide
  // main's next model request, including preparation/transport latency before its first token.
  let mainRequestActive = false;
  const autoDismissed = new Set<string>();
  let autoViewing: string | undefined;
  let autoCheck: ReturnType<typeof setImmediate> | undefined;
  const scheduleAutoView = () => {
    if (!live || autoCheck) return;
    const owner = lifetime.signal;
    autoCheck = setImmediate(() => {
      autoCheck = undefined;
      if (owner.aborted || !live) return;
      const running = [...runs.values()].filter((run) => run.state.status === "running");
      for (const id of autoDismissed) if (!running.some((run) => run.id === id)) autoDismissed.delete(id);
      // Only active workers count; a concurrency-one batch/chain follows each live step.
      const run = running.length === 1 ? running[0] : undefined;
      const foreground = [...activeCalls].filter((call) => call.foreground?.());
      // A wait in one parallel branch does not make another running main tool idle. Parent
      // orchestrators count through their active children, so codemode awaiting bg_wait works.
      const parents = new Set([...executingTools.values()].map((tool) => tool.parent).filter(Boolean));
      const mainWorking = [...executingTools].some(([id, tool]) => !parents.has(id)
        && !(tool.name === "bg_wait" && waitingHolds.size > 0)
        && !foreground.some((call) => call.toolCallId === id));
      const waiting = !mainRequestActive && !mainWorking && run && (foreground.some((call) => call.runs.includes(run)) || sessionCtx?.isIdle?.() === true || waitingHolds.size > 0);
      const eligible = boundUI && sessionCtx?.hasUI && sessionCtx.mode === "tui" && config.fleetView !== false && !fleet.promptBlocked && waiting ? run : undefined;
      if (autoViewing && autoViewing !== eligible?.id) {
        fleet.closeAutoView(autoViewing);
        autoViewing = undefined;
      }
      if (!eligible || autoViewing || autoDismissed.has(eligible.id)) return;
      if (fleet.autoOpen(eligible, {
        onDismiss: (runId) => {
          autoDismissed.add(runId);
          if (autoViewing === eligible.id) autoViewing = undefined;
        },
        onManual: () => {
          autoDismissed.add(eligible.id);
          if (autoViewing === eligible.id) autoViewing = undefined;
        },
        onRejected: () => {
          if (autoViewing === eligible.id) autoViewing = undefined;
        },
      })) autoViewing = eligible.id;
    });
  };
  const setMainRequestActive = (active: boolean) => {
    mainRequestActive = active;
    if (active && autoViewing) {
      // Yield before the first main token renders, not on a later periodic availability check.
      fleet.closeAutoView(autoViewing);
      autoViewing = undefined;
    }
    scheduleAutoView();
  };
  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") setMainRequestActive(false);
  });
  pi.on("agent_end", () => setMainRequestActive(false));
  pi.on("tool_execution_start", (event) => {
    if (!live) return;
    executingTools.set(event.toolCallId, { name: event.toolName, parent: event.parentToolCallId });
    scheduleAutoView();
  });
  pi.on("tool_execution_end", (event) => {
    executingTools.delete(event.toolCallId);
    scheduleAutoView();
  });
  pi.on("ui_prompt_start", () => {
    fleet.setPromptActive(true);
    scheduleAutoView();
  });
  pi.on("ui_prompt_end", () => {
    fleet.setPromptActive(false);
    scheduleAutoView();
  });
  pi.events.on("herdr:blocked", (data) => {
    if (!live) return;
    const hold = data as { id?: unknown; active?: unknown } | undefined;
    if (typeof hold?.active !== "boolean" || (hold.id !== undefined && typeof hold.id !== "string")) return;
    fleet.setBlocked(hold.id, hold.active);
    scheduleAutoView();
  });
  pi.events.on("herdr:waiting", (data) => {
    if (!live) return;
    const hold = data as { id?: unknown; active?: unknown } | undefined;
    if (typeof hold?.id !== "string") return;
    if (hold.active === true) waitingHolds.add(hold.id);
    else if (hold.active === false) waitingHolds.delete(hold.id);
    else return;
    scheduleAutoView();
  });

  /** Saves the run's state as a `subagents:run` entry; `ending` overrides how it ended (a run a session end stops). */
  const record = (run: Run, ending?: { status: RunView["status"]; error: string }) => {
    safely(() => {
      pi.appendEntry(RUN_ENTRY, { ...view(run), ...ending, outputPath: run.outputPath, async: run.async, cwd: run.cwd });
      const sessionId = sessionCtx?.sessionManager.getSessionId();
      if (sessionId) safely(() => pi.events.emit("execution:work:v1", {
        sessionId, producer: "subagent", id: run.id, status: ending?.status ?? run.state.status,
      }));
    });
  };

  /** The latest record of each of this session's runs that is not live (from before a reload, or a resumed session), by id. */
  const recordedRuns = (ctx: Pick<ExtensionContext, "sessionManager"> | undefined): Map<string, RecordedRun> => {
    const latest = new Map<string, RecordedRun>();
    for (const e of (ctx?.sessionManager.getBranch() ?? []) as Array<{ type?: string; customType?: string; data?: RecordedRun }>) {
      if (e.type === "custom" && e.customType === RUN_ENTRY && e.data && !runs.has(e.data.id)) latest.set(e.data.id, e.data);
    }
    return latest;
  };

  /** This session's runs, newest first: live ones, then those known only from their records. */
  const allRuns = (ctx: Pick<ExtensionContext, "sessionManager">): Array<{ view: RunView; run: () => Run }> =>
    [
      ...[...recordedRuns(ctx).values()].map((v) => ({ view: { ...v, status: recordedStatus(v) }, run: () => recordedRun(v) })),
      ...[...runs.values()].map((r) => ({ view: view(r), run: () => r })),
    ].reverse();

  /** A run by id or unique prefix: a live one (adopted after a reload included), else one known from this session's records. */
  const findRun = (id: string | undefined, ctx?: Pick<ExtensionContext, "sessionManager">): { run: Run; live: boolean } | undefined => {
    if (!id) return undefined;
    const exact = runs.get(id);
    if (exact) return { run: exact, live: true };
    const recorded = recordedRuns(ctx);
    const saved = recorded.get(id);
    if (saved) return { run: recordedRun(saved), live: false };
    const live = [...runs.values()].filter((r) => r.id.startsWith(id));
    const old = [...recorded.values()].filter((v) => v.id.startsWith(id));
    if (live.length + old.length !== 1) return undefined;
    return live[0] ? { run: live[0], live: true } : { run: recordedRun(old[0] as RecordedRun), live: false };
  };
  /** The same runs, as `@run:` references. */
  const runRefs = (ctx: Pick<ExtensionContext, "sessionManager">): RunRef[] =>
    allRuns(ctx).map((e) => ({ id: e.view.id, agent: e.view.agent, task: e.view.task, ...(e.view.label ? { label: e.view.label } : {}), status: e.view.status, model: e.view.model, run: e.run }));

  /** Jev's picks for the gaps in each item, one request per item, in parallel. */
  const plan = async (ctx: ExtensionContext, items: Item[], agents: AgentDef[], signal: AbortSignal | undefined, fork: boolean) => {
    // A plan model pair is virtual: tiers and profiles belong to the model behind it.
    const parentModel = routedModel(ctx as never) ?? ctx.model;
    const parent = { model: parentModel ? `${parentModel.provider}/${parentModel.id}` : "", thinking: pi.getThinkingLevel() };
    const available = (ctx.modelRegistry?.getAll?.() ?? []) as AvailableModel[];
    const exhausted = quotaExhausted();
    const tiers = {
      models: providerTiers(parent.model, config.tiers, config.providerTiers, available, exhausted),
      descriptions: config.tierDescriptions,
      providers: tierProviders(parent.model, available, exhausted),
    };
    let parentTokens: number | undefined;
    try {
      parentTokens = ctx.getContextUsage?.()?.tokens ?? undefined;
    } catch {
      // No usage known: the guard looks at the fork only.
    }
    const context = { fork, ...(parentTokens ? { parentTokens } : {}) };
    const askTier = Object.values(tiers.models).some(Boolean);
    const parentRequest = clip(recentTexts(ctx.sessionManager.getBranch()).user, 2_000);
    return Promise.all(
      items.map(async (item) => {
        const given: Given = { ...(item.agent ? { agent: item.agent } : {}), ...(item.model ? { model: item.model } : {}), ...(item.thinking ? { thinking: item.thinking } : {}) };
        // User-authored pins suppress only their own dimension; built-in roles are baselines.
        const named = item.agent ? agents.find((a) => a.name === item.agent) : undefined;
        const fixed = fixedAgentDefaults(named, parent.model, available, exhausted);
        const questions = pickQuestions({ ...fixed, ...given }, agents, tiers, askTier);
        const key = currentSelection();
        const generation = selectionGeneration;
        let picks: ReturnType<typeof readPicks> | undefined;
        let classifier: Resolved["classifier"];
        if (Object.keys(questions).length) {
          const controller = new AbortController();
          pendingPicks.add(controller);
          try {
            const pickSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
            const outcome = await askJev(ctx.modelRegistry, config.jev, { task: clip(item.task, 6_000), parent_request: parentRequest || "(none)", role: given.agent ?? "auto" }, questions, pickSignal);
            if (outcome.ok && currentSelection() === key && generation === selectionGeneration && outcome.selectionKey === key && !pickSignal.aborted) {
              picks = readPicks(outcome.answers, { threshold: config.jev.threshold, tiers: Object.keys(questions.tier?.criteria ?? {}) as Tier[] });
              classifier = provenanceOf(outcome);
            }
          } finally {
            pendingPicks.delete(controller);
          }
        }
        const resolved = resolve(given, agents, picks, tiers, parent, { available, context, exhausted });
        if ("error" in resolved) return resolved;
        if (!resolved.model) return { error: "No model: the session has no model selected; pass `model`." };
        if (classifier) {
          resolved.classifier = classifier;
          const fallback = resolve(given, agents, undefined, tiers, parent, { available, context, exhausted });
          if (!("error" in fallback)) pickedTargets.set(resolved, { key, generation, fallback });
        }
        return currentPick(resolved);
      }),
    );
  };

  const worktreeFor = async (cwd: string, task: string, signal: AbortSignal): Promise<string> => {
    const branch = `subagent/${slug(task)}-${shortId()}`;
    // <repo>/.worktrees/<branch, slashes as dashes>: the location every harness shares.
    const common = await pi.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeout: 10_000, signal });
    if (common.code !== 0) throw new Error(`worktree ${branch} failed: not in a git repository: ${cwd}`);
    if (signal.aborted) throw new Error("Cancelled before any subagent started.");
    const dir = `${common.stdout.trim().replace(/\/\.git\/?$/u, "")}/.worktrees/${branch.replaceAll("/", "-")}`;
    const result = await pi.exec("git", ["worktree", "add", "-q", "-b", branch, dir, "HEAD"], { cwd, timeout: 60_000, signal });
    if (result.code !== 0) throw new Error(`git worktree add ${branch} failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
    return dir;
  };

  /** Points a run's child at this runtime (its updates, its end); `onCallUpdate` streams a foreground call's progress. */
  const bindRun = (run: Run, onCallUpdate?: () => void) => {
    const link = run.link;
    if (!link) return;
    link.update = () => {
      // Preserve the discovered path even if this runtime shuts down before the child finishes.
      if (!link.sessionRecorded && run.state.sessionFile && run.state.status === "running") {
        link.sessionRecorded = true;
        record(run);
      }
      onCallUpdate?.();
    };
    link.ended = () => {
      record(run);
      refreshUI();
      scheduleAutoView();
    };
    link.system1Notice = (notice) => {
      // The shared sink checks current order/manual-reset time and deduplicates on receipt.
      // Do not compare with session start: notices received in the reload gap are still owed.
      if (live && sessionCtx) notifySystem1Notice(sessionCtx, notice, `subagent:${run.id}`);
    };
    for (const notice of link.system1Notices?.splice(0) ?? []) link.system1Notice(notice);
    // It ended while parked: its final record is owed now.
    if (link.missedEnd) {
      link.missedEnd = false;
      link.ended();
    }
  };
  /** Lets go of a run's child: nothing in this runtime hears from it again. */
  const unbindRun = (run: Run) => {
    if (!run.link) return;
    run.link.update = undefined;
    run.link.ended = undefined;
    run.link.system1Notice = undefined;
  };

  const startRun = async (
    ctx: ExtensionContext,
    item: Item,
    resolved: Resolved,
    options: { cwd: string; fork?: string; async: boolean; onUpdate: () => void; signal: AbortSignal; mayStart: () => boolean },
  ): Promise<Run | undefined> => {
    const id = shortId();
    const prepared = await discoverFamily(pi.events)?.prepare({
      kind: "subagent", label: taskLabel(item.task, item.label), operationId: id,
    }, options.signal);
    // Enrollment may cross a process boundary. Never spawn after cancellation/replacement,
    // even when the optional service ignores its signal or resolves after a reload.
    if (!options.mayStart()) {
      prepared?.finish("stopped");
      prepared?.dispose();
      return undefined;
    }
    resolved = currentPick(resolved);
    const outputPath = path.join(agentDir(), "subagents", id, "output.md");
    const link: RunLink = { done: Promise.resolve() };
    const child = new Child({
      task: item.task,
      cwd: options.cwd,
      model: resolved.model,
      thinking: resolved.thinking,
      ...(resolved.agent.tools ? { tools: resolved.agent.tools } : {}),
      ...(resolved.agent.prompt ? { systemPrompt: resolved.agent.prompt } : {}),
      ...(resolved.agent.maxTurns ? { maxTurns: resolved.agent.maxTurns } : {}),
      ...(options.fork ? { forkSession: options.fork } : {}),
      cacheRetention: CACHE_RETENTIONS.includes(config.childCacheRetention) ? config.childCacheRetention : "short",
      sessionDir: path.join(agentDir(), "subagents", "sessions"),
      extensions: prepared?.extensions,
      env: { ...requestSubagentEnv(pi.events), ...prepared?.env },
      // Through the link, not this runtime: after a reload the adopting runtime hears it.
      onUpdate: (state) => {
        run.state = state;
        link.update?.();
      },
      onSystem1Notice: (notice) => relaySystem1Notice(link, notice),
      onMessage: transcriptWriter(transcriptPath(outputPath)),
    });
    const run: Run = {
      id,
      ...(prepared ? { familyId: prepared.membership.familyId, agentId: prepared.agentId } : {}),
      agent: resolved.agent.name,
      task: item.task,
      label: taskLabel(item.task, item.label),
      model: resolved.model,
      thinking: resolved.thinking,
      byJev: resolved.byJev,
      ...(resolved.classifier ? { classifier: resolved.classifier } : {}),
      source: resolved.source,
      ...(resolved.tier ? { tier: resolved.tier } : {}),
      ...(resolved.note ? { note: resolved.note } : {}),
      ...(resolved.agent.maxTurns ? { maxTurns: resolved.agent.maxTurns } : {}),
      cwd: options.cwd,
      async: options.async,
      state: child.state,
      child,
      conversation: child.conversation,
      outputPath,
      link,
    };
    // Synchronous extension hooks (environment/editor providers) can also end the call.
    if (!options.mayStart()) {
      prepared?.finish("stopped");
      prepared?.dispose();
      return undefined;
    }
    runs.set(id, run);
    bindRun(run, options.onUpdate);
    try {
      child.start();
    } catch (error) {
      runs.delete(id);
      prepared?.finish("failed", error instanceof Error ? error.message : String(error));
      prepared?.dispose();
      throw error;
    }
    record(run);
    refreshUI();
    scheduleAutoView();
    link.done = child.done.then((state) => {
      run.state = state;
      // Transport-only ownership: this remains valid while the run is parked, without
      // retaining the old runtime's Pi/context in the observation lifecycle.
      try {
        prepared?.finish(state.status === "done" ? "done" : state.status === "stopped" ? "stopped" : "failed", state.error);
      } catch {
        // Observation failure must not prevent result persistence/delivery.
      }
      try {
        prepared?.dispose();
      } catch {
        // Transport cleanup is independent of the old runtime's `live` flag.
      }
      try {
        mkdirSync(path.dirname(outputPath), { recursive: true });
        writeFileSync(outputPath, state.output || state.error || "(no output)");
      } catch {
        // The output stays in memory.
      }
      run.child = undefined;
      try {
        if (link.ended) link.ended();
        else link.missedEnd = true;
      } catch {
        // A stale UI.
      }
    });
    return run;
  };

  /**
   * At a reload: hands the calls whose outcome is still owed (their running children included) to
   * the next runtime of this session, with the results queued and those already read.
   */
  const parkRuns = (key: string) => {
    const calls: ParkedCall[] = [];
    const taken = new Set<string>();
    for (const active of activeCalls) {
      active.park();
      active.release?.();
      const notStarted = active.notStarted();
      if (!active.runs.length && !notStarted) continue;
      calls.push({ mode: active.mode, runs: [...active.runs], notStarted });
      for (const run of active.runs) taken.add(run.id);
    }
    activeCalls.clear();
    // A running child outside any owed call (none is expected) goes along as a call of its own.
    for (const run of runs.values()) if (run.child && run.state.status === "running" && !taken.has(run.id)) calls.push({ mode: "single", runs: [run], notStarted: 0 });
    for (const run of runs.values()) unbindRun(run);
    for (const call of calls) for (const run of call.runs) runs.delete(run.id);
    park(key, { calls, owed: owedResults.splice(0), consumed: [...consumedResults], completed: [...completedCalls.values()] });
  };

  /** Takes over a call the previous runtime of this session parked: its runs are ours, and so is its result message. */
  const adoptCall = (call: ParkedCall) => {
    const owner = lifetime.signal;
    const hold = `subagents:${++holdCount}`;
    const release = () => safely(() => emitHold("herdr:background", { active: false, id: hold }));
    const active: ActiveCall = { mode: call.mode, runs: call.runs, notStarted: () => call.notStarted, park: () => undefined, release };
    activeCalls.add(active);
    safely(() => emitHold("herdr:background", { active: true, label: `subagents (${call.runs.length || call.notStarted})`, id: hold }));
    const callId = `subagent-call:${holdCount}`;
    const callName = callLabel(call.mode, call.runs.map(runLabel));
    pendingCalls.set(callId, callName);
    callExternal(callId, callName, "running");
    for (const run of call.runs) {
      // A foreground call died with the old runtime: its runs go on as background ones.
      run.async = true;
      runs.set(run.id, run);
      bindRun(run);
      external(run);
      if (run.state.status === "running") void run.link?.done.then(() => { if (!owner.aborted) external(run); });
    }
    void Promise.all(call.runs.map((run) => run.link?.done)).then(() => {
      // A later reload parked it again; the runtime after that delivers it.
      if (owner.aborted) return;
      activeCalls.delete(active);
      release();
      pendingCalls.delete(callId);
      // A chain that stopped at a step that did not succeed would not have gone on anyway.
      const stoppedChain = call.mode === "chain" && call.runs.at(-1)?.state.status !== "done";
      const n = stoppedChain ? 0 : call.notStarted;
      const note = n ? `[${n} queued task${n === 1 ? "" : "s"} never started: the session reloaded first.]` : undefined;
      if (!call.runs.length) {
        if (note) {
          const text = `Subagent ${call.mode}: ${note.slice(1, -1)}`;
          deliverResult(text, undefined, undefined, undefined, undefined, callId);
          callExternal(callId, callName, "failed", text);
        } else callExternal(callId, callName, "failed");
        return;
      }
      const unread = call.runs.filter((run) => !consumedResults.has(run.id));
      const text = unread.length ? `${finishedHeadline(call.mode, unread)}\n\n${unread.map(resultText).join("\n\n---\n\n")}${note ? `\n\n${note}` : ""}` : note ? `Subagent ${call.mode}: ${note.slice(1, -1)}` : undefined;
      if (text) deliverResult(text, unread.length ? { mode: call.mode, runs: unread.map((r) => view(r, true)) } : undefined, unread.length ? unread : undefined, call.mode, note, callId);
      callExternal(callId, callName, call.runs.every((r) => r.state.status === "done") ? "done" : "failed", text);
    });
  };

  /** What the previous runtime of this session parked at a reload. */
  const adoptParcel = (parcel: Parcel) => {
    for (const id of parcel.consumed) consumedResults.add(id);
    owedResults.push(...parcel.owed);
    for (const item of parcel.completed ?? parcel.owed) if (item.callId) {
      completedCalls.set(item.callId, item);
      const number = /^subagent-call:(\d+)$/u.exec(item.callId);
      if (number) holdCount = Math.max(holdCount, Number(number[1]));
      if (item.runs?.length) refreshOwedExternal(item.runs[0]!.id);
      else callExternal(item.callId, callLabel(item.mode ?? "single", []), "failed", item.content);
    }
    for (const call of parcel.calls) adoptCall(call);
  };

  /**
   * The result message's first line: which runs ended and how. herdr-web-ui's phone chat shows a
   * custom message as a collapsed card labelled with its first line (cut at 96 characters), so this
   * line is all a phone shows of the result until it is opened.
   */
  const finishedHeadline = (mode: Details["mode"] | undefined, list: Run[]) => {
    if (list.length === 1) {
      const run = list[0]!;
      return `Subagent "${clip(runLabel(run), 60)}" ${run.state.status === "done" ? "finished" : run.state.status} after ${formatElapsed(elapsedMs(run))}:`;
    }
    const bad = list.filter((run) => run.state.status !== "done").length;
    const labels = clip(list.map((run) => runLabel(run)).join(", "), 60);
    return `${list.length} subagents (${mode ?? "runs"}) finished${bad ? `, ${bad} not done` : ""}: ${labels}:`;
  };

  const resultText = (run: Run) => {
    const s = run.state;
    const head = `[${runLabel(run)} · ${run.agent} · ${s.model ?? run.model}${run.source?.model === "default" ? " (parent)" : ""} · ${run.thinking} · ${s.status}${s.error ? `: ${clip(s.error, 300)}` : ""}]`;
    const limited = s.status === "failed" && isRateLimit(s.error) ? interruptedNote(run) : undefined;
    // A blank line keeps the Markdown answer from running into the header when it is rendered.
    return `${head}\n\n${truncateOutput(s.output || "(no output)", run.outputPath)}${run.note ? `\n\n${run.note}` : ""}${limited ? `\n\n${limited}` : ""}`;
  };

  const usageOf = (list: Run[]): Usage => list.reduce((sum, r) => addUsage(sum, r.state.usage), emptyUsage());

  /** `@subagent:<name>` completes to a discovered agent and `@run:` to this session's runs; once per runtime (a reload clears pi's providers). */
  let autocompleteAdded = false;
  pi.on("session_start", (_event, ctx) => {
    lifetime.abort();
    lifetime = new AbortController();
    const owner = lifetime.signal;
    if (autoCheck) clearImmediate(autoCheck);
    autoCheck = undefined;
    waitingHolds.clear();
    mainRequestActive = false;
    fleet.resetPrompts();
    executingTools.clear();
    preparing.clear();
    live = true;
    sessionCtx = ctx;
    boundSessionKey = sessionKey(ctx.sessionManager);
    config = loadConfig("pi-subagents", DEFAULT_CONFIG, ctx.cwd);
    // The guidelines are part of the tool's registration: a project's `delegation` re-registers it.
    if (delegationOf(config) !== registeredDelegation) registerSubagentTool(delegationOf(config));
    bindUI(ctx);
    if (boundUI && !autocompleteAdded && typeof ctx.ui.addAutocompleteProvider === "function") {
      autocompleteAdded = true;
      try {
        ctx.ui.addAutocompleteProvider((current) => runAutocomplete(subagentAutocomplete(current, () => discoverAgents(sessionCtx?.cwd ?? ctx.cwd)), () => (sessionCtx ? runRefs(sessionCtx) : [])));
      } catch {
        // An older pi without the hook: mentions still guide the model.
      }
    }
    // Host other extensions' pills at the end of FleetView, when it is on.
    hosting = Boolean(boundUI) && config.fleetView !== false;
    yieldedTo.clear();
    announce();
    // Our runs, for pi-bg's background-tasks dialog.
    if (boundUI) pi.events.emit(ACTIVITY_SECTION, { section: ownSource });
    // After a reload: the runs the previous runtime parked. Results already due go out once the
    // session is set up; a queued callback from an earlier session is inert.
    const key = sessionKey(ctx.sessionManager);
    const parcel = key ? adopt(key) : undefined;
    if (parcel) {
      holdFlush = true;
      adoptParcel(parcel);
      const owner = lifetime.signal;
      setImmediate(() => {
        if (owner.aborted) return;
        holdFlush = false;
        flushResults(sessionCtx);
      });
    }
    refreshUI();
    scheduleAutoView();
    if (!owner.aborted) safely(() => pi.events.emit(ROLE_MODEL_READY, { ready: true }));
  });

  pi.on("session_tree", (_event, ctx) => {
    if (live) sessionCtx = ctx;
  });

  pi.on("before_agent_start", () => setMainRequestActive(true));
  pi.on("agent_start", () => setMainRequestActive(true));
  pi.on("turn_start", () => setMainRequestActive(true));

  // A prompt mentioning `@subagent:<name>`: tell the model which discovered agent that is and how to
  // delegate to it (an unknown name is named as such, with the agents that exist).
  pi.on("before_agent_start", (event, ctx) => {
    if (!("prompt" in event)) return undefined;
    const guidance = mentionGuidance(event.prompt, discoverAgents(ctx.cwd));
    if (!guidance) return undefined;
    return { message: { customType: MENTION_TYPE, content: guidance, display: false } };
  });

  // A prompt referencing `@run:<label-or-id>`: give the model that run's task, result and a compact
  // transcript (an unknown token is named as such, with the runs that exist).
  pi.on("before_agent_start", (event, ctx) => {
    if (!("prompt" in event)) return undefined;
    const context = referenceContext(event.prompt, runRefs(ctx));
    if (!context) return undefined;
    return { message: { customType: REFERENCE_TYPE, content: context, display: false } };
  });

  pi.on("session_shutdown", (event, ctx) => {
    const reason = (event as { reason?: string } | undefined)?.reason;
    lifetime.abort();
    safely(() => pi.events.emit(ROLE_MODEL_READY, { ready: false }));
    if (autoCheck) clearImmediate(autoCheck);
    autoCheck = undefined;
    autoViewing = undefined;
    mainRequestActive = false;
    autoDismissed.clear();
    executingTools.clear();
    waitingHolds.clear();
    preparing.clear();
    holdFlush = false;
    // A reload keeps the children: the next runtime of this session adopts them (handoff.ts).
    const key = reason === "reload" ? sessionKey((ctx ?? sessionCtx)?.sessionManager) : undefined;
    if (key) parkRuns(key);
    else {
      // Recorded as stopped while the session still takes entries, so the record does not say running.
      const error = SHUTDOWN_ERRORS[reason ?? ""] ?? "stopped: the session ended";
      for (const run of runs.values()) {
        if (run.child && run.state.status === "running") record(run, { status: "stopped", error });
        unbindRun(run);
        run.child?.stop();
      }
      activeCalls.clear();
    }
    stopHosting();
    safely(() => pi.events.emit(ACTIVITY_GONE, { id: ownSource.id }));
    live = false;
    owedResults.length = 0;
    completedCalls.clear();
    consumedResults.clear();
    pendingCalls.clear();
    consumedCalls.clear();
    settleWaiting = false;
    indicatorRaised = false;
    sessionCtx = undefined;
    boundSessionKey = undefined;
    boundUI = undefined;
    // The UI may already be gone; each part still lets go of its timers and listeners.
    for (const part of [widget, fleet]) {
      try {
        part.dispose();
      } catch {
        // stale UI
      }
    }
  });

  const delegationOf = (c: SubagentsConfig): Delegation => (DELEGATIONS.includes(c.delegation) ? c.delegation : DEFAULT_CONFIG.delegation);
  let registeredDelegation: Delegation | undefined;
  /** The `subagent` tool's execute, for requests over the event bus (SUBAGENTS_RUN_CHANNEL). */
  let runTool: ((id: string, params: any, signal: AbortSignal | undefined, onUpdate: undefined, ctx: any) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean }>) | undefined;
  const registerSubagentTool = (delegation: Delegation) => {
    registeredDelegation = delegation;
    const subagentTool = defineTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Each subagent adds its own context and token usage: delegate work that runs in parallel, exceeds one context, or is routine with a long tail; keep the rest in this session. action=run (default): a single `task`, parallel `tasks`, or a `chain` whose steps can use {previous}. Pass a role as `agent` (explorer, worker, reviewer, researcher, writer, planner; general only when no other role fits) and leave `model` and `thinking` empty for independent task-calibrated selection (built-in roles provide fallbacks). Set them only for deliberate overrides. `async: true` returns run ids at once and delivers each result as a message. action=status|steer|stop|result|resume take `id` (steer also `message`); resume continues a stopped or lost run, or one that hit the rate limit, as a new one.",
      promptSnippet: "Delegate self-contained tasks to subagents with their own context windows",
      promptGuidelines: promptGuidelines(delegation),
      renderShell: "self",
      parameters: Params,
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        config = loadConfig("pi-subagents", DEFAULT_CONFIG, ctx.cwd);
        bindUI(ctx);
        let action = params.action ?? "run";

        // A new run that continues a stopped or lost one: same agent, model, thinking, folder and mode.
        if (action === "resume") {
          const found = findRun(params.id, ctx);
          if (!found) throw new Error(`No run ${params.id ?? "(missing id)"}. Use action=status to list runs.`);
          params = resumeCall(found.run) as typeof params;
          action = "run";
        }

        if (action !== "run") {
          if (action === "status" && !params.id) {
            const all = allRuns(ctx).reverse();
            const text = all.length ? all.map((e) => `${e.view.id}  ${e.view.status.padEnd(7)} ${runLabel(e.view)} · ${e.view.agent}`).join("\n") : "No subagent runs in this session.";
            return { content: [{ type: "text", text }], details: { mode: "single", runs: all.map((e) => e.view) } as Details };
          }
          const found = findRun(params.id, ctx);
          if (!found) throw new Error(`No run ${params.id ?? "(missing id)"}. Use action=status to list runs.`);
          const { run } = found;
          if ((action === "steer" || action === "stop") && !found.live) throw notRunningHere(run);
          if (action === "steer") {
            steerRun(run, params.message);
            return { content: [{ type: "text", text: `Steered ${run.id}.` }], details: { mode: "single", runs: [view(run)] } as Details };
          }
          if (action === "stop") {
            run.child?.stop();
            return { content: [{ type: "text", text: `Stopping ${run.id}.` }], details: { mode: "single", runs: [view(run)] } as Details };
          }
          const note = interruptedNote(run);
          if (action === "result") {
            if (run.state.status !== "running") {
              consumedResults.add(run.id);
              refreshOwedExternal(run.id);
              safely(() => pi.events.emit("bg:external-consumed", { id: `subagent:${run.id}` }));
            }
            const output = savedOutput(run);
            const provenance = run.source?.model === "default" ? ` · ${run.model} (parent) · ${run.thinking}` : "";
            const text = `[${runLabel(run)} · ${run.agent}${provenance} · ${run.state.status}]\n\n${truncateOutput(output || "(no output yet)", run.outputPath)}${run.note ? `\n\n${run.note}` : ""}${note ? `\n\n${note}` : ""}`;
            const shown = { ...view(run, true), ...(output ? { output: clip(output, 2_000) } : {}) };
            const result = { content: [{ type: "text" as const, text }], details: { mode: "single", runs: [shown] } as Details };
            return run.state.status === "running" ? result : finalReport(result, _toolCallId);
          }
          return { content: [{ type: "text", text: `${JSON.stringify(view(run, true), null, 2)}${note ? `\n\n${note}` : ""}` }], details: { mode: "single", runs: [view(run, true)] } as Details };
        }

        const mode: Details["mode"] = params.tasks?.length ? "parallel" : params.chain?.length ? "chain" : "single";
        const rawItems: Item[] =
          mode === "parallel"
            ? (params.tasks as Item[])
            : mode === "chain"
              ? (params.chain as Item[])
              : params.task
                ? [{ task: params.task, ...(params.label ? { label: params.label } : {}), ...(params.agent ? { agent: params.agent } : {}), ...(params.model ? { model: params.model } : {}), ...(params.thinking ? { thinking: params.thinking } : {}) }]
                : [];
        // Resolve names before chain expansion: previous output must never rename a step.
        const items = rawItems.map((item) => ({ ...item, label: taskLabel(item.task, item.label) }));
        if (!items.length) throw new Error("run needs `task`, `tasks`, or `chain`.");
        if (mode === "parallel" && items.length > config.maxParallel) throw new Error(`At most ${config.maxParallel} parallel tasks.`);
        const fork = params.context === "fork" ? ctx.sessionManager.getSessionFile() : undefined;
        if (params.context === "fork" && !fork) throw new Error("context: fork needs a saved session; this one is not persisted.");

        /** Whether this call's runs are in the background: from the start (`async`), or once detached. */
        const owner = lifetime;
        // `parked`: the session reloaded and the next runtime took the runs over (handoff.ts).
        const call = { async: Boolean(params.async), detach: undefined as (() => void) | undefined, parked: false };
        const preparation = new AbortController();
        const abortPreparation = () => { if (!call.async) preparation.abort(); };
        // Unlike turn cancellation, a session end always cancels background preparation too.
        const prepSignal = AbortSignal.any([owner.signal, preparation.signal]);
        // A foreground call the user already interrupted spawns nothing: not before Jev's picks, not
        // after them. A deliberate `async` call is the user's background work and goes on regardless.
        const cancelled = () => !call.async && Boolean(signal?.aborted);
        if (cancelled()) throw new Error("Cancelled before any subagent started.");
        if (!live || owner.signal.aborted) throw new Error("The session ended before any subagent started.");
        signal?.addEventListener("abort", abortPreparation);
        const pending = {};
        const endPreparation = () => {
          if (preparing.delete(pending)) scheduleAutoView();
        };
        preparing.add(pending);
        scheduleAutoView();
        // Release even if a classifier ignores cancellation and never settles. Unique tokens keep
        // a late completion from deleting a new session's independently preparing call.
        prepSignal.addEventListener("abort", endPreparation, { once: true });
        let resolvedAll: Awaited<ReturnType<typeof plan>>;
        try {
          resolvedAll = await plan(ctx, items, discoverAgents(ctx.cwd), prepSignal, Boolean(fork));
        } catch (error) {
          signal?.removeEventListener("abort", abortPreparation);
          throw error;
        } finally {
          prepSignal.removeEventListener("abort", endPreparation);
          endPreparation();
        }
        // No await before execute() accounts for these tasks in queued, including worktree setup.
        if (cancelled() || owner.signal.aborted || !live) {
          signal?.removeEventListener("abort", abortPreparation);
          throw new Error(cancelled() ? "Cancelled before any subagent started." : "The session ended before any subagent started.");
        }
        const failed = resolvedAll.find((r): r is { error: string } => "error" in r);
        if (failed) {
          signal?.removeEventListener("abort", abortPreparation);
          throw new Error(failed.error);
        }
        const resolved = resolvedAll as Resolved[];
        const concurrency = Math.max(1, Number.isFinite(config.concurrency) ? Math.floor(config.concurrency) : 1);

        const started: Run[] = [];
        const details = (): Details => ({ mode, runs: started.map((r) => view(r)) });
        const update = () => {
          if (live && !owner.signal.aborted) onUpdate?.({ content: [{ type: "text", text: `${started.filter((r) => r.state.status === "running").length} running` }], details: details() });
        };

        const cwdFor = async (item: Item) => {
          const base = path.resolve(ctx.cwd, item.cwd ?? params.cwd ?? ".");
          return params.worktree ? worktreeFor(base, item.task, prepSignal) : base;
        };

        /**
         * Nothing queued spawns once the session is gone (a reload, /new: its result would reach no
         * one), nor once a foreground call is cancelled; a deliberate async call keeps going.
         */
        const mayStart = () => live && !owner.signal.aborted && !prepSignal.aborted && !cancelled();
        const runOne = async (item: Item, r: Resolved, dequeue: () => void, chain?: { step: number; of: number }): Promise<Run | undefined> => {
          if (!mayStart()) return undefined;
          const cwd = await cwdFor(item);
          if (!mayStart()) return undefined;
          const run = await startRun(ctx, item, r, { cwd, ...(fork ? { fork } : {}), async: call.async, onUpdate: update, signal: prepSignal, mayStart });
          if (!run) return undefined;
          dequeue();
          started.push(run);
          // Starting can itself synchronously trigger cancellation. A parked child belongs
          // to its adopter; otherwise stop it before wiring this call's controls.
          if (!mayStart()) {
            if (!call.parked) run.child?.stop();
            return run;
          }
          if (call.async) external(run, chain);
          update();
          // A foreground run stops with the call, unless it has been moved to the background.
          const abort = () => {
            if (!call.async && !call.parked) run.child?.stop();
          };
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
          if (!call.async && call.detach) detachers.set(run.id, call.detach);
          await run.child?.done;
          signal?.removeEventListener("abort", abort);
          detachers.delete(run.id);
          // The chain stops at a step that did not succeed: that step is its last.
          if (call.async && !owner.signal.aborted) external(run, chain && run.state.status === "done" ? chain : undefined);
          return run;
        };

        let waiting = items.length;
        /** Set for a foreground call: it returns at once when a reload parks its runs. */
        let onPark: () => void = () => undefined;
        const active: ActiveCall = {
          toolCallId: _toolCallId,
          mode,
          runs: started,
          notStarted: () => waiting,
          foreground: () => !call.async && !call.parked,
          park: () => {
            call.parked = true;
            onPark();
          },
        };
        const kind = () => (call.async ? "async" : "sync");
        const execute = async (): Promise<Run[]> => {
          queued[kind()] += waiting;
          const dequeue = () => {
            if (waiting <= 0) return;
            waiting--;
            queued[kind()]--;
          };
          try {
            if (mode === "chain") {
              let previous = "";
              const done: Run[] = [];
              for (const [index, item] of items.entries()) {
                const run = await runOne({ ...item, task: item.task.replaceAll("{previous}", previous) }, resolved[index] as Resolved, dequeue, { step: index + 1, of: items.length });
                if (!run) break;
                done.push(run);
                if (run.state.status !== "done") break;
                previous = run.state.output;
              }
              return done;
            }
            const queue = items.map((item, index) => ({ item, index }));
            const done: Run[] = [];
            const worker = async () => {
              for (let next = queue.shift(); next; next = queue.shift()) {
                try {
                  const run = await runOne(next.item, resolved[next.index] as Resolved, dequeue);
                  if (!run) break;
                  done[next.index] = run;
                } catch (error) {
                  preparation.abort();
                  for (const run of started) run.child?.stop();
                  throw error;
                }
              }
            };
            const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, worker));
            const failure = workers.find((result) => result.status === "rejected");
            if (failure?.status === "rejected") throw failure.reason;
            return done.filter(Boolean);
          } finally {
            // A chain that stopped early leaves steps that will never run.
            queued[kind()] -= waiting;
            waiting = 0;
            scheduleAutoView();
            signal?.removeEventListener("abort", abortPreparation);
            refreshUI();
          }
        };

        /** Report `work` as a message when it ends; meanwhile herdr shows background work. */
        const deliverLater = (work: Promise<Run[]>) => {
          backgroundCount++;
          // Released by id: without one, pi-herdr ends the oldest hold, which may be another extension's.
          const hold = `subagents:${++holdCount}`;
          safely(() => emitHold("herdr:background", { active: true, label: `subagents (${items.length})`, id: hold }));
          active.release = () => safely(() => emitHold("herdr:background", { active: false, id: hold }));
          const callId = `subagent-call:${holdCount}`;
          const callName = callLabel(mode, items.map((i) => taskLabel(i.task, i.label)));
          pendingCalls.set(callId, callName);
          callExternal(callId, callName, "running");
          void work
            .then((list) => {
              backgroundCount--;
              activeCalls.delete(active);
              pendingCalls.delete(callId);
              safely(() => emitHold("herdr:background", { active: false, id: hold }));
              if (owner.signal.aborted) return;
              const unread = list.filter((run) => run && !consumedResults.has(run.id));
              const content = unread.length ? `${finishedHeadline(mode, unread)}\n\n${unread.map(resultText).join("\n\n---\n\n")}` : undefined;
              if (content) deliverResult(content, { mode, runs: unread.map((r) => view(r, true)) }, unread, mode, undefined, callId);
              callExternal(callId, callName, list.every((r) => r.state.status === "done") ? "done" : "failed", content);
            })
            .catch((error: unknown) => {
              backgroundCount--;
              activeCalls.delete(active);
              safely(() => emitHold("herdr:background", { active: false, id: hold }));
              pendingCalls.delete(callId);
              if (owner.signal.aborted) return;
              const content = `Subagent ${mode} failed: ${error instanceof Error ? error.message : String(error)}`;
              deliverResult(content, undefined, undefined, undefined, undefined, callId);
              callExternal(callId, callName, "failed", content);
            });
        };

        const ids = () => started.map((r) => `${r.id} (${runLabel(r)} · ${r.agent}, ${r.model}${r.source?.model === "default" ? " (parent)" : ""}, ${r.thinking})${r.note ? `: ${r.note}` : ""}`).join(", ");

        activeCalls.add(active);
        if (call.async) {
          deliverLater(execute());
          // Let the runs start so their ids exist.
          await new Promise((r) => setTimeout(r, 50));
          return {
            content: [{ type: "text", text: `Started ${mode} in the background${started.length ? `: ${ids()}` : ""}. Results arrive as messages; use action=status, steer, stop, or result with an id meanwhile.${ctx.mode === "tui" && ctx.hasUI ? " If nothing else is left to do, end your turn: it stays open until a result arrives (typing ends the wait)." : ""}${hasBg() && started.length ? ` bg_wait ${started.map((r) => `subagent:${r.id}`).join(" or ")} waits for a single run.` : ""}` }],
            details: details(),
          };
        }

        // In the foreground until the user moves the call to the background (b in FleetView or the viewer).
        const detached = new Promise<"detached">((resolve) => {
          call.detach = () => {
            if (call.async) return;
            queued.sync -= waiting;
            queued.async += waiting;
            call.async = true;
            for (const r of started) {
              r.async = true;
              detachers.delete(r.id);
              if (r.state.status === "running") external(r);
            }
            refreshUI();
            scheduleAutoView();
            resolve("detached");
          };
        });
        // A reload while it runs: the call dies with this runtime, and the next one delivers the results as messages.
        const parked = new Promise<"parked">((resolve) => {
          onPark = () => resolve("parked");
        });
        const work = execute();
        let done: Run[] | "detached" | "parked";
        try {
          done = await Promise.race([work, detached, parked]);
        } catch (error) {
          activeCalls.delete(active);
          throw error;
        }
        if (done === "parked") {
          void work.catch(() => undefined);
          return {
            content: [{ type: "text", text: `The session reloaded while this ${mode} ran: ${ids() || "nothing had started"}. Its results arrive as messages.` }],
            details: details(),
          };
        }
        if (done === "detached") {
          deliverLater(work);
          return {
            content: [{ type: "text", text: `The user moved this ${mode} to the background: ${ids()}. Results arrive as messages; use action=status, steer, stop, or result with an id meanwhile.${ctx.mode === "tui" && ctx.hasUI ? " If nothing else is left to do, end your turn: it stays open until a result arrives (typing ends the wait)." : ""}` }],
            details: details(),
          };
        }
        activeCalls.delete(active);
        for (const r of started) detachers.delete(r.id);
        if (!done.length) throw new Error(signal?.aborted ? "Cancelled before any subagent started." : "No subagent started.");
        const skipped = items.length - done.length;
        const text = `${mode === "chain" ? resultText(done.at(-1) as Run) : done.map(resultText).join("\n\n---\n\n")}${skipped > 0 && signal?.aborted ? `\n\n[Cancelled: ${skipped} queued task${skipped === 1 ? "" : "s"} never started.]` : ""}`;
        const allFailed = done.every((r) => r.state.status !== "done");
        return finalReport({
          content: [{ type: "text" as const, text }],
          details: { mode, runs: done.map((r) => view(r, true)) } as Details,
          usage: usageOf(done) as never,
          ...(allFailed ? { isError: true } : {}),
        }, _toolCallId);
      },

      renderCall(args, theme, context) {
        const a = args as { action?: string; agent?: string; task?: string; label?: string; tasks?: unknown[]; chain?: unknown[]; async?: boolean; id?: string };
        const action = a.action ?? "run";
        const what =
          action !== "run"
            ? `${action}${a.id ? ` ${a.id}` : ""}`
            : a.tasks?.length
              ? `${a.tasks.length} parallel tasks`
              : a.chain?.length
                ? `chain of ${a.chain.length}`
                : `${taskLabel(a.task ?? "", a.label)} · ${a.agent ?? "auto"}`;
        return new RowLine(theme, () => ({ tone: toneOfTool(context, context.lastComponent !== undefined), title: "Subagent", detail: `${what}${a.async ? " (async)" : ""}` }));
      },

      renderResult(result, { expanded }, theme) {
        const d = result.details as Details | undefined;
        if (!d?.runs?.length) {
          const first = result.content[0];
          return new Text(first?.type === "text" ? first.text : "", 0, 0);
        }
        const icon = (s: RunView["status"]) => glyph(theme, runTone(s));
        const sep = theme.fg("muted", " · ");
        const flat = (text: string) => text.replace(/\s+/gu, " ").trim();
        // Every run is exactly two clipped rows, so the block never changes height or reflows
        // while runs progress: identity left and stats flush right, then what the run is doing
        // (or ended with) below. Only expanded output wraps.
        const buildBody = () => {
          const rows: Row[] = [];
          for (const evidence of d.runs) {
            const liveRun = evidence.status === "running" ? runs.get(evidence.id) : undefined;
            const r = liveRun ? view(liveRun, true) : evidence;
            rows.push({
              left: `${icon(r.status)} ${theme.fg("accent", runLabel(r))}${sep}${r.agent}${sep}${shortModel(r.model)}${modelSourceMark(r.source, theme)}${r.note ? theme.fg("dim", ` (${r.note})`) : ""}${sep}${r.thinking}`,
              right: [formatElapsed(r.seconds * 1000), `${r.turns} turns`, ...(r.cost ? [`$${r.cost.toFixed(3)}`] : []), r.id],
            });
            const detail = r.error
              ? theme.fg("error", flat(r.error))
              : r.status === "running"
                ? theme.fg("dim", flat(r.activity ?? "starting…"))
                : theme.fg("dim", flat(r.output?.split("\n").find((l) => l.trim()) ?? r.task));
            rows.push({ left: `  ${theme.fg("muted", "↳")} ${detail}` });
            if (expanded && r.output) rows.push({ left: "", markdown: r.output.split("\n").slice(0, 40).join("\n"), indent: 4 });
          }
          return new RowsText(rows, (text) => theme.fg("dim", text));
        };
        return {
          invalidate() {},
          render(width: number) {
            const body = buildBody();
            return expanded ? new Block(theme, () => ({ tone: runsTone(d.runs), title: "Subagent", body, expanded: true })).render(width) : body.render(width);
          },
        };
      },
    });
    runTool = subagentTool.execute;
    pi.registerTool(subagentTool);
  };
  registerSubagentTool(delegationOf(config));
  registerReportRenderer(pi);
  pi.registerMessageRenderer<{ mode?: string; runs?: RunView[]; batches?: Array<{ runs?: RunView[] }> }>("subagent-result", (message, options, theme) => {
    const d = message.details;
    const runs = d?.runs ?? d?.batches?.flatMap((b) => b.runs ?? []) ?? [];
    const text = typeof message.content === "string" ? message.content : message.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    const title = text.trim().split("\n")[0] || "Subagent result";
    if (!options.expanded) {
      const summary = runs.length > 1 ? runs.map((run) => `${runLabel(run)} · ${run.status} · ${formatElapsed(run.seconds * 1000)}`).join("; ") : title;
      return new RowLine(theme, () => ({ tone: runsTone(runs), title: summary }));
    }
    return messageView(theme, message, options, { tone: runsTone(runs), title });
  });
  // status and result only read run records; run, steer, stop and resume start or control agents.
  declareReadOnlyCalls(pi.events, "subagent", subagentCallReadOnly);
  // Other extensions start foreground runs over the bus (subagents-run-contract.ts): the answer is a Promise on the request.
  pi.events.on(SUBAGENTS_RUN_CHANNEL, (data) => {
    const request = data as Partial<SubagentsRunRequest> | undefined;
    const tasks = request?.tasks;
    if (!request || request.version !== 1 || !request.ctx || !runTool) return;
    if (!Array.isArray(tasks) || !tasks.length || tasks.length > config.maxParallel || tasks.some((t) => !t || typeof t.task !== "string" || !t.task.trim())) return;
    const ctx = request.ctx as ExtensionContext;
    const call = runTool;
    request.result = (async () => {
      try {
        const result = await call(randomUUID(), { action: "run", tasks }, request.signal, undefined, ctx);
        const shown = (result.details as Details | undefined)?.runs ?? [];
        return {
          runs: shown.map((v) => ({ label: v.label ?? v.id, status: v.status, output: findRun(v.id, ctx) ? savedOutput(findRun(v.id, ctx)!.run) : v.output ?? "", ...(v.error ? { error: v.error } : {}) })),
          isError: Boolean(result.isError),
        };
      } catch (error) {
        return { runs: [{ label: "subagents", status: "failed", output: "", error: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    })();
  });

  // PiFi's web app shows the runs and stats as views instead of the TUI list.
  onWebCommand(pi, ["subagents"], (_n, args) => args === "" || /^stats(\s+(all|--all))?$/u.test(args) || /^show\s+\S+$/u.test(args), (_n, args, ctx) => {
    const usdText = (v: number | undefined) => (v === undefined ? "-" : `$${v.toFixed(2)}`);
    if (args.startsWith("show")) {
      const found = findRun(args.split(/\s+/u)[1], ctx);
      if (!found) return { title: "Subagent runs", body: webText("No such run in this session."), actions: [{ label: "Back to runs", command: "/subagents" }] };
      const { run } = found;
      const running = run.state.status === "running";
      return runWebView(view(run), {
        ...(running
          ? { log: compactTranscript(run.conversation.messages, run.task, VIEW_LOG_CHARS) }
          : { result: savedOutput(run).slice(0, VIEW_RESULT_CHARS) }),
        steer: found.live && running && Boolean(run.child),
        resume: resumable(run.state) && recordedOnBranch(ctx, run.id),
      });
    }
    if (args.startsWith("stats")) {
      const all = /\b(all|--all)\b/u.test(args);
      const records = all
        ? readAllRuns(path.join(agentDir(), "sessions"))
        : runRecords((ctx.sessionManager.getBranch() ?? []) as Array<{ type?: string; customType?: string; data?: unknown }>);
      const stats = computeStats(latestPerRun(records));
      return {
        title: all ? "Subagent stats (all sessions)" : "Subagent stats",
        body: section(undefined, [
          webText(`Runs: ${stats.runs} · total ${usdText(stats.totalCost)} · failed ${stats.failed} · rate-limited ${stats.rateLimited}`),
          webTable(["Role", "Runs", "Median cost", "Total cost"], stats.byRole.map((r) => [r.role, String(r.runs), usdText(r.medianCost), usdText(r.totalCost)])),
          webTable(["Model", "Runs", "Median cost per turn"], stats.byModel.map((m) => [m.model, String(m.runs), usdText(m.medianCostPerTurn)])),
          { t: "list", items: Object.entries(stats.bySource).map(([k, n]) => webText(`${k}: ${n}`)) },
        ]),
        actions: [{ label: "Back to runs", command: "/subagents" }],
      };
    }
    return runsWebView(allRuns(ctx).map((e) => e.view));
  });

  /** Whether the current branch records this run; a resume starts new work from that record. */
  const recordedOnBranch = (ctx: Pick<ExtensionContext, "sessionManager">, id: string): boolean =>
    ((ctx.sessionManager.getBranch() ?? []) as Array<{ type?: string; customType?: string; data?: { id?: unknown } }>).some((e) => e.type === "custom" && e.customType === RUN_ENTRY && e.data?.id === id);

  /** Whether this runtime still serves the session a command came from (it may change while a dialog is open). */
  const owns = (ctx: Pick<ExtensionContext, "sessionManager">): boolean => live && boundSessionKey !== undefined && sessionKey(ctx.sessionManager) === boundSessionKey;
  const resuming = new Set<string>();

  /** `/subagents steer <id> [message]`: asks for the message when none came, then reads the run again. */
  const steerCommand = async (ref: string | undefined, message: string, ctx: ExtensionContext) => {
    const running = () => {
      const found = owns(ctx) ? findRun(ref, ctx) : undefined;
      if (!found) throw new Error(`No run ${ref ?? "(missing id)"} in this session.`);
      if (!found.live) throw notRunningHere(found.run);
      if (!found.run.child || found.run.state.status !== "running") throw new Error(`Run ${found.run.id} is ${found.run.state.status}; only running runs can be steered.`);
      return found.run;
    };
    try {
      let run = running();
      let text: string | undefined = message;
      if (!text.trim()) {
        text = await ctx.ui.input(`Message for ${runLabel(run)} (${run.id})`, "What should it do differently?");
        if (!text?.trim()) return;
        run = running();
      }
      steerRun(run, text);
      ctx.ui.notify(`Steered ${runLabel(run)} (${run.id}).`, "info");
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    }
  };

  /** `/subagents resume <id>`: the tool's resume, started in the background for the user. */
  const resumeCommand = async (ref: string | undefined, ctx: ExtensionContext) => {
    const found = owns(ctx) ? findRun(ref, ctx) : undefined;
    if (!found || !recordedOnBranch(ctx, found.run.id)) return ctx.ui.notify(`No run ${ref ?? "(missing id)"} on this branch.`, "warning");
    const { id } = found.run;
    if (!runTool) return ctx.ui.notify("Subagents cannot be started in this session.", "warning");
    if (resuming.has(id)) return ctx.ui.notify(`Run ${id} is already being resumed.`, "warning");
    resuming.add(id);
    try {
      const result = await runTool(`command-${randomUUID()}`, { ...resumeCall(found.run), async: true }, undefined, undefined, ctx);
      const started = (result.details as Details | undefined)?.runs?.[0];
      ctx.ui.notify(`Resumed ${id}${started ? ` as ${started.id}` : ""} in the background; its result arrives as a message.`, "info");
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    } finally {
      resuming.delete(id);
    }
  };

  pi.registerCommand("subagents", {
    description: "Browse this session's subagent runs and view their conversations (/subagents [id], /subagents show|steer|resume <id>, /subagents stop [id|all], /subagents stats [all])",
    handler: async (args, ctx) => {
      const [verb, target] = args.trim().split(/\s+/u);
      if (verb === "steer") return steerCommand(target, args.trim().replace(/^steer\s*\S*\s*/u, ""), ctx);
      if (verb === "resume") return resumeCommand(target, ctx);
      if (verb === "show") {
        const found = findRun(target, ctx);
        if (!found) return ctx.ui.notify(`No single run matches "${target ?? ""}".`, "warning");
        if (ctx.mode === "tui") return fleet.show(ctx.ui, found.run);
        const v = view(found.run);
        return ctx.ui.notify(`${v.id}  ${v.status}  ${runLabel(v)} · ${v.agent}\n\n${savedOutput(found.run).slice(0, 2_000) || "(no output yet)"}`, "info");
      }
      if (verb === "stats") {
        const all = args.split(/\s+/u).some((a) => a === "all" || a === "--all");
        const records = all
          ? readAllRuns(path.join(agentDir(), "sessions"))
          : runRecords((ctx.sessionManager.getBranch() ?? []) as Array<{ type?: string; customType?: string; data?: unknown }>);
        const statsText = formatStats(computeStats(latestPerRun(records)), all ? "in all sessions" : "in this session", Math.max(40, Math.min(process.stdout.columns || 100, 120)));
        if (statsText.includes("\n") && ctx.mode === "tui") appendReport(pi, "Subagent stats", statsText);
        else ctx.ui.notify(statsText, "info");
        return;
      }
      if (verb === "stop") {
        const running = [...runs.values()].filter((r) => r.child && r.state.status === "running");
        const ask = /\s--ask$/u.test(args.trimEnd());
        const wanted = target === "--ask" ? undefined : target;
        let chosen = wanted === "all" || (!wanted && running.length === 1) ? running : wanted ? running.filter((r) => r.id.startsWith(wanted)) : [];
        if (!chosen.length) {
          const which = running.map((r) => `${r.id} ${runLabel(r)} · ${r.agent}`).join(", ");
          ctx.ui.notify(!running.length ? "No subagents are running." : wanted ? `No running run matches "${wanted}". Running: ${which}.` : `Say which: /subagents stop <id> or all. Running: ${which}.`, "info");
          return;
        }
        if (ask) {
          const names = chosen.map((r) => `${runLabel(r)} · ${r.agent} (${r.id})`);
          if (!(await ctx.ui.confirm(chosen.length === 1 ? `Stop ${names[0]}?` : `Stop ${chosen.length} subagents?`, names.join("\n")))) return;
          if (!owns(ctx)) return ctx.ui.notify("The session changed; nothing stopped.", "warning");
          // Only what the question listed, and only what is still running.
          chosen = chosen.filter((r) => runs.get(r.id) === r && r.child && r.state.status === "running");
          if (!chosen.length) return ctx.ui.notify("Already ended; nothing stopped.", "info");
        }
        for (const r of chosen) r.child?.stop();
        ctx.ui.notify(`Stopping ${chosen.map((r) => `${runLabel(r)} · ${r.agent} (${r.id})`).join(", ")}.`, "info");
        return;
      }
      const label = (r: RunView) => `${r.id}  ${r.status.padEnd(7)} ${runLabel(r)} · ${r.agent} · ${r.model} · ${r.thinking}`;
      let list = allRuns(ctx);
      if (!list.length) {
        ctx.ui.notify("No subagent runs in this session.", "info");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify(list.map((e) => label(e.view)).join("\n"), "info");
        return;
      }
      const id = args.trim();
      if (id) {
        const matches = list.filter((e) => e.view.id.startsWith(id));
        const only = matches.length === 1 ? matches[0] : list.find((e) => e.view.id === id);
        if (!only) {
          ctx.ui.notify(`No single run matches "${id}".`, "warning");
          return;
        }
        const run = only.run();
        await fleet.show(ctx.ui, run);
        return;
      }
      for (;;) {
        const width = String(list.length).length;
        const labels = list.map((e, i) => `${String(i + 1).padStart(width)}. ${label(e.view)}`);
        const choice = await ctx.ui.select("Subagent runs", labels);
        const entry = choice === undefined ? undefined : list[labels.indexOf(choice)];
        if (!entry) return;
        const run = entry.run();
        await fleet.show(ctx.ui, run);
        list = allRuns(ctx);
      }
    },
  });
}

/** A row; with `markdown`, that text rendered as Markdown and indented instead of `left`. */
type Row = { left: string; right?: string[]; wrap?: boolean; markdown?: string; indent?: number };

/** Tool-result rows, clipped to the width (stats kept flush right) unless marked to wrap. */
const runTone = (status: RunView["status"]): Tone =>
  status === "running" ? "running" : status === "done" ? "done" : status === "stopped" ? "stopped" : status === "lost" ? "attention" : "failed";

const runsTone = (runs: ReadonlyArray<Pick<RunView, "status">>): Tone => {
  const bad = (st: string) => st === "failed" || st === "error";
  if (runs.some((r) => bad(r.status))) return "failed";
  if (runs.length && runs.every((r) => r.status === "stopped")) return "stopped";
  return "done";
};

class RowsText implements Component {
  constructor(
    private readonly rows: Row[],
    private readonly dim: (text: string) => string = (text) => text,
  ) {}
  invalidate(): void {}
  render(width: number): string[] {
    const w = Math.max(1, width);
    return this.rows.flatMap((r) => {
      if (r.markdown !== undefined) {
        const pad = " ".repeat(Math.min(r.indent ?? 0, Math.max(0, w - 1)));
        const lines = new Markdown(r.markdown.trim(), 0, 0, getMarkdownTheme()).render(Math.max(1, w - pad.length));
        while (lines.length && !lines.at(-1)?.trim()) lines.pop();
        return lines.map((l) => pad + l);
      }
      return r.wrap ? wrapTextWithAnsi(r.left, w) : [this.line(r.left, r.right, w)];
    });
  }

  /** Stats flush right; on a narrow row they drop whole trailing parts (id, cost, ...) so the identity keeps most of it. */
  private line(left: string, right: string[] | undefined, w: number): string {
    if (!right?.length) return truncateToWidth(left, w, "…");
    const lw = visibleWidth(left);
    const want = Math.min(lw, Math.ceil(w * 0.6));
    let parts = right;
    while (parts.length && visibleWidth(parts.join(" · ")) + 2 + want > w) parts = parts.slice(0, -1);
    if (!parts.length) return truncateToWidth(left, w, "…");
    const stats = this.dim(parts.join(" · "));
    const sw = visibleWidth(stats);
    const kept = truncateToWidth(left, w - sw - 2, "…");
    return kept + " ".repeat(Math.max(2, w - visibleWidth(kept) - sw)) + stats;
  }
}
