// pi-bg: background jobs and services for pi.
//
// - bg_run starts a job (a finite command whose result the agent needs) or a service (a server,
//   tunnel or watcher). A job wakes the agent when it exits; a service wakes it once when its
//   `ready` pattern matches, or if it exits.
// - bg_wait keeps the turn going until a job ends, so the agent is visibly working (in pi, herdr,
//   tmux) while it waits. It returns early when the user types, on Esc, or after its timeout.
//   Ending the turn with an agent job running waits the same way (agent_before_settle), and the
//   outcome continues the run. That wait has no timeout, and also covers outside work marked `settle`.
// - bg_logs reads a log (or lists the tasks); bg_kill stops one.
// - Progress (progress.ts): standard bars (tqdm, pytest, ...) are detected, the agent may declare a
//   format or regex (bg_run's `progress`), and a task may write `done/total` to $PI_BG_PROGRESS. It
//   shows in /tasks rows, the pill, the waiting message and the agent's text; nothing otherwise.
// - Claude Code's layout: a pill under the prompt (`2 tasks`, `1 failed` while a failure is
//   unseen); ↓ then Enter, or a click, opens the background-tasks dialog, as does `/tasks` (aliases
//   `/bashes`, `/ps`, `/bg`). `/stop` stops every task. Outside the TUI, a footer status `bg`.
// - With pi-subagents installed (activity.ts), its list under the prompt ends with this pill, and
//   the dialog lists its runs too.
//
// Other extensions, through pi.events (all optional; without listeners nothing happens):
//   emits  herdr:background {active,label,id}  while an agent job runs that will wake the agent
//                                              (pi-herdr shows it as the pane token $bg);
//                                              agent:background is its PiFi-neutral twin, emitted with it
//          herdr:waiting {active,label,id}     while a turn is kept open only to wait (bg_wait, or a
//                                              job at the turn's end); label names what it waits
//                                              on (pi-herdr shows it as the pane token $wait);
//                                              agent:waiting is its PiFi-neutral twin, emitted with it
//          herdr:notify {title,body,sound,unlessFocused}  when a task the user started ends
//          herdr:split {command,cwd}           /bg's "follow in a herdr split" (when pi-herdr answers herdr:probe)
//          bg:tasks {tasks}                    a snapshot after every change (with `progress` when known)
//          bg:killed {id,command,cwd}          after bg_kill or /bg stops a task
//   reads  bg:external {id,label,state,summary?,result?,settle?}  outside work bg_wait can wait on (state
//                                              running|done|failed); `result` is Markdown and bg_wait
//                                              renders it as such. `settle`: the work will wake the agent
//                                              with `result` when it ends; a turn that ends while it runs
//                                              waits for it, as for an agent job, and delivers the result
//                                              in its place (then emits bg:external-consumed)
//          bg:annotate {task,by,detail?,wait?,represented?}  what another extension knows about a task
//                                              (pi-marimo: the kernel state of the notebook a server serves or
//                                              a job drives); `wait` names outside work that bg_wait on the task
//                                              waits for once it is up, and that bg_logs lists under the task.
//                                              `represented`: that outside work's own rows (pi-marimo's notebook
//                                              rows) stand for this running task, so /tasks and the pill leave
//                                              it out, and bg_wait on that outside work waits on the task, whose
//                                              result carries the output. No detail clears it.
//          bg:stop {task}                      stop this session's running task (pi-marimo's `S` in a notebook
//                                              view stops the server its row stands for)
//          bg:probe {reply}                    reply() when pi-bg is loaded
//
// marimo without pi-marimo (marimo.ts): a `marimo edit nb.py` service is named `marimo nb.py` and is
// ready when marimo prints its URL.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentBeforeSettleEvent, BoundaryResult, ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Row, toneOfTool } from "./transcript-style.ts";
import { WORKING_MESSAGE_EVENT } from "./working-message.ts";
import { Type } from "typebox";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { ownerKey } from "./host-activity.ts";
import { elapsed, footerStatus, header, liveQueueNow, marimoNote, nameFromCommand, outcome, progressText, queueLabel, report, runtime, shortProgress, taskLine, timedOutcome, waitedText } from "./format.ts";
import { CATALOGUE, FORMAT_NAMES, bar, eta, etaText, percent } from "./progress.ts";
import { bounded, grep, head, tail } from "./log.ts";
import { type Kind, type Task, type TaskEvent, isActive, parsePattern, registry, validateLoad } from "./registry.ts";
import {
  ACTIVITY_CHANGED,
  ACTIVITY_GONE,
  ACTIVITY_HOST,
  ACTIVITY_SECTION,
  type ActivityEntry,
  type ActivityPill,
  type ActivitySection,
  PILL_HOST_PRIORITY,
  hostOutranks,
  readHost,
  stableKey,
  stoppable,
} from "./activity.ts";
import { type DialogResult, TasksDialog } from "./dialog.ts";
import { onWebCommand, tasksWebView, taskWebView, text as webText } from "./pifi-web.ts";
import { FULL_SCREEN } from "./frame.ts";
import { PillView } from "./pill.ts";
import { LiveRows } from "./live-rows.ts";
import { LogViewer } from "./viewer.ts";
import { MARIMO_READY, marimoName, marimoServer } from "./marimo.ts";
import { type Block, blocks, blocksView } from "./result-view.ts";
import { reportResultView, runResultView, taskState, type WakeDetails, waitResultView, wakeView } from "./rows.ts";
import { transcriptCheckpoint } from "./transcript-contract.ts";
import { TASK_ENTRY, progressTenth, taskRecord } from "./task-entry.ts";

const STARTUP_WAIT_MS = 1_500;

/** Pi's error for a ctx used after the session it belonged to was replaced or reloaded. */
const isStaleCtx = (error: unknown) => error instanceof Error && /\bstale\b/iu.test(error.message);
const WAIT_DEFAULT_S = 1_800;
const WAIT_MAX_S = 3_600;
const LOGS_DEFAULT = 60;
const LOGS_MAX = 400;
const LOGS_BYTES = 12_000;
/** The log tail in a task's view (`/tasks output <id>`). */
const OUTPUT_LINES = 80;
const OUTPUT_BYTES = 8_000;
const EXTERNAL_KEEP_MS = 10 * 60_000;

/** What another extension says about a task (bg:annotate). */
export interface Annotation {
  by: string;
  detail: string;
  wait: string[];
  /** Another source's rows (the outside work in `wait`) stand for this task while it runs. */
  represented?: boolean;
}

export interface External {
  id: string;
  label: string;
  state: "running" | "done" | "failed";
  summary?: string;
  /** Optional completed output, in Markdown; acknowledging its return suppresses a duplicate wake-up. */
  result?: string;
  /** The work will wake the agent with `result` when it ends: a turn that ends while it runs waits for it. */
  settle?: boolean;
  updatedAt: number;
}

type Reason = "done" | "message" | "timeout" | "aborted";

interface Waiter {
  /** Task or external ids; empty means any running agent job. */
  targets: Set<string>;
  any: boolean;
  /** bg_run's short startup check: takes only its own task, never other tasks' news. */
  silent: boolean;
  /** The turn-end wait: also takes settle outside work. */
  settle?: boolean;
  finished: Task[];
  readied: Task[];
  externals: External[];
  /** Other tasks that ended (or got ready) meanwhile; delivered with this wait's result. */
  extras: Block[];
  resolve: (r: Reason) => void;
}

const RunParams = Type.Object({
  command: Type.String({ description: "Shell command (bash -c), run in its own process group with stdout and stderr to a log file" }),
  kind: Type.Union([Type.Literal("job"), Type.Literal("service")], {
    description: "job: finite, you need its result (tests, builds, fits, exports, long scripts). service: keeps running (dev or notebook servers, tunnels, watchers)",
  }),
  name: Type.Optional(Type.String({ description: "Short label for the footer and lists, e.g. `tests`, `vite`" })),
  ready: Type.Optional(Type.String({ description: "service: regex (case-insensitive, or /src/flags) for the log line that means it is up; you are woken once when it matches" })),
  timeout: Type.Optional(Type.Number({ description: "job: kill it after this many seconds of execution (excludes queue time)" })),
  heavy: Type.Optional(Type.Boolean({ description: "Finite job with substantial local CPU, memory or disk load: queue across Pi sessions on this host. Do not set for remote CI waits, small checks or services." })),
  workers: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "Only with heavy: true. Actual worker limit for the entire command tree, not an enforced cap. Omit for unknown parallelism." })),
  bounded: Type.Optional(Type.Boolean({ description: "Only with heavy: true. Modest RAM and disk and no uncontrolled parallelism. Defaults to one CPU worker. Jobs wider than the host's small lane queue as bulk." })),
  keep: Type.Optional(Type.Boolean({ description: "service: leave it running when this pi session ends (a server the user works in)" })),
  progress: Type.Optional(
    Type.String({
      description: `Where its progress shows up in the log, when the command prints countable progress that is not detected on its own: a format (${CATALOGUE.map((f) => f.name).join(", ")}, percent, fraction) or a regex with one group (a percent) or two (done, total), or named groups pct / done and total. "none" turns detection off. Omit it otherwise; never declare progress the command does not print.`,
    }),
  ),
  cwd: Type.Optional(Type.String({ description: "Working directory (default: the session's)" })),
});

const WaitParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Task id or name; default: whichever running job ends first" })),
  timeout: Type.Optional(Type.Number({ description: `Seconds to wait at most (default ${WAIT_DEFAULT_S}, max ${WAIT_MAX_S})` })),
});

const LogsParams = Type.Object({
  id: Type.Optional(Type.String({ description: "Task id or name; omit to list all tasks" })),
  lines: Type.Optional(Type.Number({ description: `Lines to return (default ${LOGS_DEFAULT}, max ${LOGS_MAX})` })),
  grep: Type.Optional(Type.String({ description: "Only lines matching this regex (case-insensitive, or /src/flags)" })),
  head: Type.Optional(Type.Boolean({ description: "The first lines instead of the last" })),
});

const KillParams = Type.Object({ id: Type.String({ description: "Task id or name" }) });

/** pi-cc-render draws these tools' call rows but leaves the result row to them (the live task line). */
const OWN_RESULT = { ccstyleOwnResult: true, renderShell: "self" } as const;

const callRow = (theme: Theme, context: { isError?: boolean; isPartial?: boolean; executionStarted?: boolean; lastComponent?: unknown } | undefined, title: string, detail?: string) =>
  new Row(theme, () => ({ tone: toneOfTool(context ?? {}, context?.lastComponent !== undefined), title, detail: detail || undefined }));

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });
/** Declare an outcome where it is produced, before any wait combines it with other blocks. */
const completedReport = (text: string): Block => ({ text, checkpoint: { id: randomUUID(), kind: "report" } });

export default function piBg(pi: ExtensionAPI) {
  const reg = registry();
  const externals = new Map<string, External>();
  const annotations = new Map<string, Annotation>();
  /** Outside work by id; `marimo:fit.py` also finds `marimo:nb/fit.py` when that is the only match. */
  const findExternal = (id: string): External | undefined => {
    const exact = externals.get(id);
    if (exact) return exact;
    const colon = id.indexOf(":");
    if (colon < 0) return undefined;
    const [prefix, rest] = [id.slice(0, colon + 1), id.slice(colon + 1)];
    const hits = [...externals.values()].filter((x) => x.id.startsWith(prefix) && x.id.endsWith(`/${rest}`));
    const running = hits.filter((x) => x.state === "running");
    return running.length === 1 ? running[0] : hits.length === 1 ? hits[0] : undefined;
  };
  /** A running task's annotation. */
  const noteOf = (t: Task): Annotation | undefined => (t.status === "running" ? annotations.get(t.id) : undefined);
  /** A running task another source's rows stand for: left out of /tasks and the pill. */
  const represented = (t: Task): boolean => noteOf(t)?.represented === true;
  /** The running task that drives this outside work and is shown as it, to wait on instead. */
  const driverOf = (x: External): Task | undefined =>
    x.state === "running" ? reg.running(sessionId).find((t) => represented(t) && noteOf(t)!.wait.includes(x.id)) : undefined;
  const waiters = new Set<Waiter>();
  const waitingMessages = new Map<string, string>();
  /** The same waits' `herdr:waiting` labels (what they wait on), by owner. */
  const waitingNames = new Map<string, string>();
  /** Ids whose herdr:background hold is active. */
  const holds = new Set<string>();
  let ctx: ExtensionContext | undefined;
  let attached = false;
  let unsubscribe: (() => void) | undefined;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let hostPillOff: (() => void) | undefined;
  let lastHostPill: string | undefined;
  let startupWake: ReturnType<typeof setImmediate> | undefined;
  let sessionGeneration = 0;
  /** The session this instance serves: the only one whose tasks it lists, waits on, wakes and kills. */
  let sessionId = "";
  let lastStatus: string | undefined;
  let herdrActive = false;
  /** The running jobs the agent started: what bg_wait without an id waits for. */
  const agentJobs = () => reg.active(sessionId).filter((t) => t.kind === "job" && t.origin === "agent");
  /** Running outside work that will wake the agent (bg:external with `settle`): a turn's end waits for it too. */
  const settleWork = () => [...externals.values()].filter((x) => x.settle && x.state === "running");
  /** The tasks a bg_wait is waiting on. */
  const waitingIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const w of waiters) {
      if (w.silent) continue;
      for (const id of w.targets) ids.add(id);
      if (w.any) for (const t of agentJobs()) ids.add(t.id);
    }
    return ids;
  };
  /** When the user last sent a message: failures before it no longer alert in the pill. */
  let dismissedAt = 0;
  /** Other extensions' sources (pi-subagents' runs), listed in the dialog. */
  const others = new Map<string, ActivitySection>();
  /** The hosts showing our pill in their list under the prompt (pi-subagents' FleetView), by id. */
  const hosts = new Set<string>();
  const hosted = () => hosts.size > 0;
  /** Our identity as a host (activity.ts): the pill host, which the FleetView host outranks. */
  const me = { host: "bg", priority: PILL_HOST_PRIORITY };
  /** Hosts that outrank us and are present: we host nothing until they are gone. */
  const yieldedTo = new Set<string>();
  /** Whether we host other sources' pills now: in the TUI, shown by no one, outranked by no one. */
  const hosting = () => attached && tui() && !hosted() && yieldedTo.size === 0;
  /** Other sources whose pills ours counts while we host (pi-marimo's notebooks). */
  const guests = new Map<string, ActivitySection>();
  const hostGuest = (s: ActivitySection) => {
    if (!hosting() || typeof s.pill !== "function" || typeof s.setHosted !== "function") return;
    if (guests.get(s.id) === s) return;
    guests.set(s.id, s);
    try {
      s.setHosted(true, me.host);
    } catch {
      guests.delete(s.id);
    }
  };
  const releaseGuests = () => {
    for (const s of guests.values()) {
      try {
        s.setHosted?.(false, me.host);
      } catch {
        // Its session may be gone.
      }
    }
    guests.clear();
  };
  /** Host the others' pills (when we may), announcing ourselves so sources offer themselves again. */
  const startHosting = () => {
    if (!hosting()) return;
    for (const s of others.values()) hostGuest(s);
    emit(ACTIVITY_HOST, { ...me });
  };
  const tui = () => ctx?.mode === "tui";
  /** Our pill and our guests': `2 tasks · 1 notebook`. */
  const combinedPill = (now: number): ActivityPill | undefined => {
    const own = pillOf(now);
    const parts: Array<{ pill: ActivityPill | undefined; section?: ActivitySection }> = [{ pill: own }];
    for (const s of guests.values()) {
      try {
        parts.push({ pill: s.pill?.(now), section: s });
      } catch {
        // Another extension's bug must not break the pill.
      }
    }
    const shown = parts.filter((p): p is { pill: ActivityPill; section?: ActivitySection } => !!p.pill);
    if (!shown.length) return undefined;
    const labels = shown.map((p) => p.pill.label).filter(Boolean);
    const alerts = shown.map((p) => p.pill.alert).filter(Boolean);
    // A guest's rows keep the guest's identity in their key, so a click or Enter reaches its own view.
    const rows = shown.flatMap((p) => (p.pill.rows ?? []).map((r) => (p.section ? { ...r, key: stableKey(p.section.id, r.key) } : r)));
    return { label: labels.join(" \u00b7 "), ...(alerts.length ? { alert: alerts.join(" \u00b7 ") } : {}), ...(rows.length ? { rows } : {}) };
  };
  /** The guest that offered a combined row, and the row's own key. */
  const guestRow = (key: string): { section: ActivitySection; key: string } | undefined => {
    const at = key.indexOf("\0");
    const section = at > 0 ? guests.get(key.slice(0, at)) : undefined;
    return section ? { section, key: key.slice(at + 1) } : undefined;
  };
  const pill = new PillView({
    pill: (now) => combinedPill(now),
    open: () => (ctx ? openDialog(ctx.ui, hasQueuedJob()).catch(() => undefined) : undefined),
    openRow: (key) => {
      const g = guestRow(key);
      return g && ctx ? g.section.open(g.key, ctx.ui).catch(() => undefined) : undefined;
    },
    canStopRow: (row) => {
      const g = guestRow(row.key);
      return !!g && stoppable(g.section, { ...row, key: g.key });
    },
    stopRow: (key) => {
      const g = guestRow(key);
      return g?.section.stop?.(g.key);
    },
  }, "pi-bg-pill");
  const bindPill = () => pill.setUI(attached && tui() && !hosted() ? (ctx?.ui as any) : undefined);

  const entryStatus = (t: Task): ActivityEntry["status"] =>
    isActive(t) ? "running" : t.status === "done" ? "done" : t.status === "killed" ? "stopped" : "failed";
  /** A failure the user has not seen: it ended after their last message and is not dismissed. */
  const alerting = (t: Task) => (t.status === "failed" || t.status === "timeout") && (t.endedAt ?? 0) > dismissedAt && !reg.cleared.has(t.id);
  const hasQueuedJob = () => reg.active(sessionId).some((t) => t.kind === "job" && t.status === "queued" && !represented(t));
  const pillOf = (now: number): ActivityPill | undefined => {
    const running = reg.active(sessionId).filter((t) => !represented(t));
    const failed = reg.list(sessionId).filter(alerting).length;
    if (!running.length && !failed) return undefined;
    // One task's progress, when exactly one running task has any: `2 tasks · fit 45%`.
    const measured = running.filter((t) => t.progress);
    const one = measured.length === 1 ? measured[0] : undefined;
    const count = running.length ? `${running.length} task${running.length === 1 ? "" : "s"}` : "tasks";
    const queued = running.filter((t) => t.status === "queued").length;
    const label = one ? `${count} · ${running.length === 1 ? "" : `${one.name} `}${shortProgress(one)}` : count;
    let visibleLabel = queued ? `${label} · ${queued} queued` : label;
    const jobs = running.filter((t) => t.kind === "job" && t.activityId);
    const view = jobs.length ? reg.hostActivity?.()?.current() : undefined;
    if (view && view.sampledAt <= now && now - view.sampledAt <= 15_000) {
      const first = jobs.find((t) => t.status === "queued");
      const row = first && view.jobs.find((r) => r.id === first.activityId && r.state === "queued");
      if (first && row) {
        const summary = queued === 1 ? `Queued ${truncateToWidth(first.name, 12, "…")}` : `${queued} queued`;
        const detail = row.ahead ? `${row.ahead} ahead` : row.earlier ? `${row.earlier} earlier` : row.reason;
        visibleLabel = [summary, detail].filter(Boolean).join(" · ");
      } else if (!first) {
        const waiting = view.jobs.filter((r) => r.state === "queued").length;
        if (waiting) visibleLabel += ` · ${waiting} waiting on host`;
      }
    }
    return { label: visibleLabel, ...(failed ? { alert: `${failed} failed` } : {}) };
  };
  /** A row's progress, before its runtime: `45% · ~3m`; the bar goes last, flush right, so bars line up. */
  const progressStats = (t: Task, now: number): string | undefined => {
    const p = t.status === "running" ? t.progress : undefined;
    if (!p) return undefined;
    const left = eta(p, now);
    return `${percent(p)}${left === undefined ? "" : ` · ${etaText(left)}`}`;
  };
  /** `fit ███▌░░░░ 45% · 2:14` for the settle-wait's working message, which has no transcript row. */
  const waitLabel = (t: Task) => {
    if (t.status === "queued") return `${t.name} ${queueLabel(t, liveQueueNow(t))}`;
    const p = t.status === "running" ? t.progress : undefined;
    const label = p ? `${t.name} ${bar(p.fraction, 8)} ${percent(p)} · ${runtime(t)}` : `${t.name} ${runtime(t)}`;
    return [label, waitedText(t)].filter(Boolean).join(" · ");
  };
  const section: ActivitySection = {
    id: "bg",
    title: "tasks",
    noun: "task",
    // Running first (oldest first), then what ended (newest first).
    entries: (now) =>
      [...reg.active(sessionId).filter((t) => !represented(t)), ...reg.list(sessionId).filter((t) => !isActive(t)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))].map((t) => ({
        key: t.id,
        label: t.name,
        detail: [t.status === "queued" ? `queued: ${t.queueReason ?? "waiting for host capacity"}` : undefined, noteOf(t)?.detail, t.status === "running" ? t.progress?.note : undefined, t.command.replace(/\s+/gu, " ").trim()].filter(Boolean).join(" · "),
        status: entryStatus(t),
        stats:
          t.status === "running"
            ? [
                waitingIds().has(t.id) ? "waiting" : undefined,
                t.kind === "service" ? (t.ready ? "ready" : t.readyPattern ? "starting" : "service") : undefined,
                progressStats(t, now),
                runtime(t, now),
                t.requestedAt === undefined ? undefined : `waited ${elapsed(t.startedAt - t.requestedAt)}`,
              ]
                .filter(Boolean)
                .join(" · ") + (t.progress ? ` ${bar(t.progress.fraction)}` : "")
            : t.status === "queued" ? `queued · ${elapsed(now - (t.requestedAt ?? now))}` : `${outcome(t)} · ${runtime(t, now)}`,
        startedAt: t.requestedAt ?? t.startedAt,
        ...(t.endedAt ? { endedAt: t.endedAt } : {}),
      })),
    open: (key, ui) => {
      const t = reg.find(key, sessionId);
      return t ? openLog(ui as ExtensionContext["ui"], t) : Promise.resolve();
    },
    stop: (key) => {
      const t = reg.find(key, sessionId);
      if (t && isActive(t)) return stopTask(t, "user");
    },
    dismiss: (key) => {
      const t = reg.find(key, sessionId);
      if (!t || isActive(t)) return;
      reg.cleared.add(t.id);
      refresh();
    },
    pill: (now) => pillOf(now),
    openDialog: (ui) => openDialog(ui as ExtensionContext["ui"], hasQueuedJob()),
    setHosted: (on, host) => {
      const id = host ?? "subagents";
      const before = hosted();
      if (on) hosts.add(id);
      else hosts.delete(id);
      if (before === hosted()) return;
      // Hosted, our pill sits beside the guests' in the host's list: they go back to it.
      if (hosted()) releaseGuests();
      else for (const s of others.values()) hostGuest(s);
      bindPill();
      refresh();
    },
  };
  const offerSection = () => {
    if (attached && tui()) emit(ACTIVITY_SECTION, { section });
  };
  pi.events.on(ACTIVITY_HOST, (data) => {
    const other = readHost(data);
    if (other.host === me.host) return;
    offerSection();
    if (hostOutranks(other, me)) {
      // A host under the prompt takes over: our guests' pills belong in its list now.
      yieldedTo.add(other.host);
      releaseGuests();
      pill.update();
    } else if (hosting()) {
      // A lesser host announcing itself yields to us once it hears from us.
      emit(ACTIVITY_HOST, { ...me });
    }
  });
  // Other sources, for the dialog.
  pi.events.on(ACTIVITY_SECTION, (data) => {
    const s = (data as { section?: ActivitySection } | undefined)?.section;
    if (s && s.id !== section.id && typeof s.entries === "function" && typeof s.open === "function") {
      others.set(s.id, s);
      hostGuest(s);
      pill.update();
    }
  });
  pi.events.on(ACTIVITY_GONE, (data) => {
    const id = (data as { id?: string } | undefined)?.id ?? "";
    others.delete(id);
    guests.delete(id);
    // A host that left: it no longer shows us, and no longer outranks us.
    const wasHosted = hosted();
    hosts.delete(id);
    const resumed = yieldedTo.delete(id);
    if (wasHosted !== hosted() || resumed) {
      startHosting();
      bindPill();
      refresh();
    }
    pill.update();
  });
  // A guest's content changed: our pill shows it.
  pi.events.on("activity:prompt-tab", (data) => {
    const request = data as { handled?: boolean; phase?: string } | undefined;
    if (request && !request.handled) request.handled = pill.tab(request.phase === "active");
  });
  pi.events.on(ACTIVITY_CHANGED, (data) => {
    if (guests.has((data as { id?: string } | undefined)?.id ?? "")) pill.update();
  });

  const emit = (channel: string, data: unknown) => {
    try {
      pi.events.emit(channel, data);
      if (channel === "herdr:background" || channel === "herdr:waiting") pi.events.emit(channel.replace("herdr:", "agent:"), data);
    } catch {
      // A failing listener must not break us.
    }
  };

  const snapshot = () =>
    reg.list(sessionId).map((t) => ({
      id: t.id,
      name: t.name,
      kind: t.kind,
      command: t.command,
      cwd: t.cwd,
      status: t.status,
      ready: t.ready,
      origin: t.origin,
      keep: t.keep,
      willWake: t.origin === "agent" && isActive(t) && !t.delivered,
      ...(t.queueReason ? { queueReason: t.queueReason } : {}),
      logPath: t.logPath,
      ...(t.progress
        ? { progress: { fraction: t.progress.fraction, source: t.progress.source, ...(t.progress.count ? { count: t.progress.count } : {}), ...(t.progress.note ? { note: t.progress.note } : {}) } }
        : {}),
    }));

  /**
   * Runs a callback that fires outside a pi handler (a timer, a registry event). Pi invalidates a
   * session's ctx on replacement; if one got past us without a session_shutdown, every ctx call
   * throws, and an uncaught throw from a timer takes pi down. Treat it as the shutdown we missed.
   */
  const guarded = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      if (attached && isStaleCtx(error)) detachSession();
      else throw error;
    }
  };

  const updateStatus = () => {
    if (!attached || !ctx?.hasUI) return;
    const s = tui() ? undefined : footerStatus(reg.list(sessionId));
    if (s === lastStatus) return;
    lastStatus = s;
    ctx.ui.setStatus("bg", s);
  };

  /** Hold herdr:background for every agent job that will wake the agent. */
  const syncHolds = () => {
    if (!attached) return;
    const want = new Set([
      ...reg.active(sessionId).filter((t) => t.origin === "agent" && t.kind === "job" && !t.delivered).map((t) => t.id),
      ...[...owed.keys()].filter((id) => reg.tasks.has(id)),
    ]);
    for (const id of want) {
      if (holds.has(id)) continue;
      holds.add(id);
      emit("herdr:background", { active: true, label: reg.tasks.get(id)?.name ?? id, id: `bg:${id}` });
    }
    for (const id of [...holds]) {
      if (want.has(id)) continue;
      holds.delete(id);
      emit("herdr:background", { active: false, id: `bg:${id}` });
    }
  };

  /**
   * Redraws for bg_run rows whose task is running, one per row (keyed by tool call), only when the
   * line a row shows changed: an ended task's rows redraw once more, then drop. Pi hands each render a
   * fresh invalidate that re-renders at once, so a redraw re-registers its row.
   */
  const liveRows = new LiveRows();
  /** Running bg_wait calls by tool call: the tasks they wait on and their live row line. */
  const waitRows = new Map<string, { tasks: () => Task[]; line: () => string }>();
  const redrawRows = () => {
    liveRows.tick((id) => {
      const task = reg.tasks.get(id);
      return task !== undefined && isActive(task);
    });
  };
  const syncHostPill = () => {
    const want = attached && tui() && reg.active(sessionId).some((t) => t.kind === "job" && t.activityId && !represented(t));
    if (!want) {
      hostPillOff?.();
      hostPillOff = undefined;
      lastHostPill = undefined;
      return;
    }
    lastHostPill = pillOf(Date.now())?.label;
    if (hostPillOff) return;
    hostPillOff = reg.hostActivity?.()?.subscribe(() => {
      if (!attached || !tui()) return;
      const next = pillOf(Date.now())?.label;
      if (lastHostPill === next) return;
      lastHostPill = next;
      guarded(() => {
        pill.update();
        emit(ACTIVITY_CHANGED, { id: section.id });
      });
    });
  };
  const refresh = () => {
    syncHostPill();
    redrawRows();
    updateStatus();
    pill.update();
    emit(ACTIVITY_CHANGED, { id: section.id });
    syncHolds();
    emit("bg:tasks", { tasks: snapshot() });
  };

  // ---- waking the agent ----

  const wakeText = (t: Task, kind: "end" | "ready"): string => {
    if (kind === "ready") {
      return `Background service ${t.name} (${t.id}) is ready${t.readyLine ? `: ${t.readyLine}` : ""}. It keeps running; bg_logs ${t.id} reads its log.`;
    }
    const what = t.kind === "job" ? "Background job" : "Background service";
    return `${what} ${t.name} (${t.id}) ended: ${timedOutcome(t)}.\n\n${report(t)}`;
  };

  /**
   * Wake-ups owed to the agent. They are sent only while pi is idle: a follow-up queued during a turn
   * is dropped when the user presses Esc, and pi would start a turn in the middle of a compaction.
   * Whatever bg_wait, bg_logs or bg_kill delivers meanwhile is no longer owed.
   */
  const owed = new Map<string, "end" | "ready">();
  const wake = (t: Task, kind: "end" | "ready") => {
    owed.set(t.id, kind);
    flushOwed();
  };
  const flushOwed = (c: Pick<ExtensionContext, "isIdle"> | undefined = ctx) => {
    if (!attached || !owed.size || !c?.isIdle()) return;
    const parts: string[] = [];
    const sent: { id: string; kind: "end" | "ready"; status: string }[] = [];
    for (const [id, kind] of owed) {
      const t = reg.tasks.get(id);
      if (!t || (kind === "end" ? t.delivered : t.readyDelivered)) continue;
      if (kind === "end") t.delivered = true;
      else t.readyDelivered = true;
      parts.push(wakeText(t, kind));
      sent.push({ id, kind, status: t.status });
    }
    owed.clear();
    if (!parts.length) return;
    try {
      const message = { customType: "pi-bg", content: parts.join("\n\n---\n\n"), display: true, details: { tasks: sent } };
      pi.sendMessage(
        sent.some((item) => item.kind === "end") ? transcriptCheckpoint(message, { id: randomUUID(), kind: "report" }) : message,
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      // The session went away under us.
    }
    refresh();
  };
  /** After a reload: outcomes that arrived while no session was attached are owed now. */
  const oweFromState = () => {
    for (const t of reg.tasks.values()) {
      if (t.origin !== "agent" || t.sessionId !== sessionId) continue;
      if (!isActive(t) && !t.delivered) owed.set(t.id, "end");
      else if (t.status === "running" && t.ready && t.readyPattern && !t.readyDelivered) owed.set(t.id, "ready");
    }
  };

  /** Hands an ended or ready task to all matching waiters; true when any took it. */
  const toWaiter = (t: Task, kind: "end" | "ready"): boolean => {
    let matched = false;
    for (const w of [...waiters]) {
      const targeted = w.targets.has(t.id) || (w.any && kind === "end" && t.kind === "job" && t.origin === "agent");
      if (!targeted) continue;
      if (kind === "end") {
        t.delivered = true;
        w.finished.push(t);
      } else {
        t.readyDelivered = true;
        w.readied.push(t);
      }
      matched = true;
      w.resolve("done");
    }
    if (matched) return true;
    const open = [...waiters].find((w) => !w.silent);
    if (!open) return false;
    if (kind === "end") t.delivered = true;
    else t.readyDelivered = true;
    open.extras.push(kind === "end"
      ? completedReport(`${t.name} (${t.id}) ended: ${timedOutcome(t)}. bg_logs ${t.id} for its output.`)
      : { text: `${t.name} (${t.id}) is ready${t.readyLine ? `: ${t.readyLine}` : ""}.` });
    return true;
  };

  const notifyUser = (t: Task) => {
    const ok = t.status === "done";
    if (ctx?.hasUI) ctx.ui.notify(`bg: ${t.name} ${timedOutcome(t)}`, ok ? "info" : "warning");
    emit("herdr:notify", { title: `${t.name} ${ok ? "finished" : outcome(t)}`, body: `ran ${runtime(t)}`, sound: "done", unlessFocused: true });
  };

  /** Record admission changes and progress in tenths, not each poll. */
  const recordedTenth = new Map<string, string>();
  const record = (e: TaskEvent) => {
    const t = e.task;
    const key = `${t.status}:${t.queueReason ?? ""}:${progressTenth(t) ?? ""}`;
    if (e.type === "change" && recordedTenth.get(t.id) === key) return;
    recordedTenth.set(t.id, key);
    try {
      pi.appendEntry(TASK_ENTRY, taskRecord(t));
      const sessionId = ctx?.sessionManager.getSessionId();
      if (sessionId) emit("execution:work:v1", {
        sessionId, producer: "bg", id: t.id, status: t.status, kind: t.kind, ready: t.ready,
        ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
      });
    } catch {
      // No session to record in: remote hosts just miss this change.
    }
  };

  const onTask = (e: TaskEvent) => {
    const t = e.task;
    record(e);
    if (e.type === "ready" && t.origin === "agent" && !t.readyDelivered) {
      if (!toWaiter(t, "ready")) wake(t, "ready");
    }
    if (e.type === "end") {
      const awaited = [...waiters].some((w) => w.targets.has(t.id) || (w.any && t.kind === "job" && t.origin === "agent"));
      if (t.killedBy === "session") t.delivered = true;
      else if (awaited) toWaiter(t, "end");
      else if (t.origin === "user" || t.adopted) notifyUser(t);
      else if (t.killedBy === "agent") t.delivered = true;
      else if (!t.delivered) {
        if (t.killedBy === "user") {
          t.delivered = true;
          if (attached) {
            pi.sendMessage(
              transcriptCheckpoint({ customType: "pi-bg", content: t.startedAt ? `The user stopped background task ${t.name} (${t.id}) after ${runtime(t)}.` : `The user cancelled background job ${t.name} (${t.id}) before it started.`, display: true, details: { id: t.id, kind: "end", status: t.status } }, { id: randomUUID(), kind: "report" }),
              { deliverAs: "nextTurn" },
            );
          }
        } else if (!toWaiter(t, "end")) wake(t, "end");
      }
    }
    refresh();
  };

  // ---- waiting ----

  /**
   * The `Waiting on …` working message for one wait: pi's native message, and the same claim on
   * the optional footer's channel (working-message.ts), and a `herdr:waiting` hold naming `what`
   * it waits on. `set()` paints or refreshes it; `release()` clears it and paints whatever other
   * wait remains.
   */
  const holdWorking = (c: ExtensionContext, generation: number, label: () => string, what: () => string) => {
    const owner = `bg-wait/${randomUUID()}`;
    const live = () => attached && generation === sessionGeneration && c.hasUI;
    const paint = () => c.ui.setWorkingMessage([...waitingMessages.values()].at(-1));
    return {
      set: () => {
        if (!live()) return;
        const message = `Waiting on ${label()}…`;
        if (waitingMessages.get(owner) !== message) {
          waitingMessages.set(owner, message);
          paint();
          emit(WORKING_MESSAGE_EVENT, { owner, message });
        }
        // herdr shows the pane working meanwhile; this says the turn only waits, so typing ends it.
        // The names alone, not the ticking times: the hold is sent again only when they change.
        const names = what();
        if (names !== waitingNames.get(owner)) {
          waitingNames.set(owner, names);
          emit("herdr:waiting", { active: true, label: names, id: owner });
        }
      },
      release: () => {
        const owned = waitingMessages.delete(owner);
        if (waitingNames.delete(owner)) emit("herdr:waiting", { active: false, id: owner });
        if (!owned || !live()) return;
        try {
          paint();
        } finally {
          emit(WORKING_MESSAGE_EVENT, { owner });
        }
      },
    };
  };

  /**
   * The agent ends its turn with a job running that would wake it: wait for the job here, so the
   * run does not settle (pi, herdr and tmux keep showing it working) and the outcome continues the
   * run instead of waking an idle agent. Typing or Esc ends the wait; the job then wakes the agent
   * as usual. Pi exposes no abort signal at this boundary, so Esc is read from the terminal.
   * Outside work marked `settle` (bg:external) is waited for the same way, and the wait has no timeout.
   * `event.context.canContinue` is not consulted: after an ordinary reply it is false (the context
   * ends with the assistant message), and the outcome entry this returns is what makes the
   * continuation valid; Pi re-checks it after committing the entries.
   */
  let settleWaiting = false;
  /**
   * Pi takes its working indicator down at agent_end, before this boundary, so a settle-wait put
   * it back up (with the `Waiting on …` message) and it stays up until the run settles. A run the
   * wait continues starts a turn, and Pi owns the indicator again.
   */
  let indicatorRaised = false;
  const lowerIndicator = (c: ExtensionContext) => {
    if (!indicatorRaised) return;
    indicatorRaised = false;
    try {
      // Hidden takes it down; shown again only sets the default back, as no run is streaming now.
      c.ui.setWorkingVisible?.(false);
      c.ui.setWorkingVisible?.(true);
    } catch {
      // UI gone.
    }
  };
  const waitAtSettle = async (event: AgentBeforeSettleEvent, c: ExtensionContext): Promise<BoundaryResult> => {
    if (settleWaiting || !attached || !tui() || event.outcome !== "completed" || event.continue) return {};
    if (c.hasPendingMessages() || (!agentJobs().length && !settleWork().length) || [...waiters].some((w) => !w.silent)) return {};
    const generation = sessionGeneration;
    const label = () => [...agentJobs().map(waitLabel), ...settleWork().map((x) => x.label)].join(" · ");
    const working = holdWorking(c, generation, label, () => [...agentJobs().map((t) => t.name), ...settleWork().map((x) => x.label)].join(" · "));
    let ticks = 0;
    let waiter: Waiter | undefined;
    let reason: Reason;
    let offKeys: (() => void) | undefined;
    settleWaiting = true;
    try {
      working.set();
      try {
        c.ui.setWorkingVisible?.(true);
        indicatorRaised = true;
      } catch {
        // No indicator to raise: the message still reaches the footer's channel.
      }
      const waiting = waitFor({ targets: new Set(), any: true, silent: false, settle: true }, undefined, () => {
        if (!attached || generation !== sessionGeneration) return "aborted";
        if (c.hasPendingMessages()) return "message";
        if (!agentJobs().length && !settleWork().length) return "done";
        if (++ticks % 4 === 0) working.set();
        return undefined;
      });
      waiter = waiting.waiter;
      try {
        offKeys = c.ui.onTerminalInput((data) => {
          if (data === "\x1b") waiting.waiter.resolve("aborted");
          return undefined;
        });
      } catch {
        // No terminal input hook: typing still interrupts.
      }
      refresh();
      reason = await waiting.done;
    } finally {
      settleWaiting = false;
      offKeys?.();
      waiter?.resolve("aborted");
      working.release();
    }
    refresh();
    if (reason !== "done" || (!waiter?.finished.length && !waiter?.externals.length)) return {};
    const parts: string[] = [];
    const tasks: { id: string; kind: "end"; status: string }[] = [];
    for (const t of waiter.finished) {
      owed.delete(t.id);
      parts.push(wakeText(t, "end"));
      tasks.push({ id: t.id, kind: "end", status: t.status });
    }
    for (const x of waiter.externals) {
      parts.push(typeof x.result === "string" ? x.result : externalLine(x));
      if (typeof x.result === "string") pi.events.emit("bg:external-consumed", { id: x.id });
      tasks.push({ id: x.id, kind: "end", status: x.state });
    }
    if (waiter.extras.length) parts.push(`Also meanwhile:\n${waiter.extras.map((e) => `- ${e.text}`).join("\n")}`);
    return {
      entries: [...event.entries, transcriptCheckpoint({ type: "custom_message" as const, customType: "pi-bg", content: parts.join("\n\n---\n\n"), display: true, details: { tasks } }, { id: randomUUID(), kind: "report" })],
      continue: true,
    };
  };
  pi.on("agent_before_settle", waitAtSettle);

  const waitFor = (
    w: Omit<Waiter, "resolve" | "finished" | "readied" | "externals" | "extras">,
    timeoutMs: number | undefined,
    tick: (() => Reason | undefined) | undefined,
  ): { waiter: Waiter; done: Promise<Reason> } => {
    let resolve!: (r: Reason) => void;
    const done = new Promise<Reason>((r) => {
      resolve = r;
    });
    let settled = false;
    const waiter: Waiter = { ...w, finished: [], readied: [], externals: [], extras: [], resolve: () => {} };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => finish("timeout"), timeoutMs);
    const ticker = tick
      ? setInterval(() => {
          try {
            const r = tick();
            if (r) finish(r);
          } catch {
            finish("aborted");
          }
        }, 250)
      : undefined;
    function finish(r: Reason) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (ticker) clearInterval(ticker);
      waiters.delete(waiter);
      resolve(r);
    }
    waiter.resolve = finish;
    waiters.add(waiter);
    return { waiter, done };
  };

  const externalLine = (x: External) => `${x.label} (${x.id}): ${x.state}${x.summary ? ` · ${x.summary}` : ""}`;
  const consumeExternal = (x: External): Block[] => {
    if (x.state === "running") return [{ text: externalLine(x) }];
    const heading = completedReport(externalLine(x));
    if (typeof x.result !== "string") return [heading];
    const result = x.result;
    pi.events.emit("bg:external-consumed", { id: x.id });
    return [heading, { text: result, markdown: true }];
  };

  pi.events.on("bg:annotate", (data) => {
    const d = data as { task?: unknown; by?: unknown; detail?: unknown; wait?: unknown } | undefined;
    if (typeof d?.task !== "string" || !reg.tasks.has(d.task)) return;
    if (typeof d.detail !== "string" || !d.detail) annotations.delete(d.task);
    else {
      const wait = Array.isArray(d.wait) ? d.wait.filter((w): w is string => typeof w === "string") : [];
      annotations.set(d.task, { by: typeof d.by === "string" ? d.by : "", detail: d.detail, wait, ...((d as { represented?: unknown }).represented === true ? { represented: true } : {}) });
    }
    // Only what draws: a bg:tasks snapshot here would bounce back to the annotator.
    pill.update();
    emit(ACTIVITY_CHANGED, { id: section.id });
  });
  pi.events.on("bg:external-consumed", (data) => {
    const id = (data as { id?: unknown } | undefined)?.id;
    const x = typeof id === "string" ? externals.get(id) : undefined;
    if (x) delete x.result;
  });
  pi.events.on("bg:external", (data) => {
    const d = data as Partial<External> | undefined;
    if (!d?.id || typeof d.id !== "string") return;
    const state = d.state === "done" || d.state === "failed" ? d.state : "running";
    const x: External = { id: d.id, label: d.label || d.id, state, summary: d.summary, ...(typeof d.result === "string" ? { result: d.result } : {}), ...(d.settle === true ? { settle: true } : {}), updatedAt: Date.now() };
    // Ended outside work is kept a while for a late bg_wait, then forgotten.
    for (const [id, old] of externals) if (old.state !== "running" && x.updatedAt - old.updatedAt > EXTERNAL_KEEP_MS) externals.delete(id);
    // Waiters retain this same object even after being resolved. Updating it in place keeps
    // their queued snapshots in sync with partial reads and consumption before they resume.
    const retained = externals.get(x.id);
    if (retained) {
      delete retained.result;
      Object.assign(retained, x);
    }
    const current = retained ?? x;
    externals.set(x.id, current);
    if (state !== "running") {
      for (const w of waiters) {
        if (!w.targets.has(x.id) && !(w.settle && x.settle)) continue;
        w.externals.push(current);
        w.resolve("done");
      }
    }
  });
  pi.events.on("bg:stop", (data) => {
    const id = (data as { task?: unknown } | undefined)?.task;
    const t = typeof id === "string" ? reg.find(id, sessionId) : undefined;
    if (t && isActive(t)) void stopTask(t, "user").catch(() => undefined);
  });
  pi.events.on("bg:probe", (data) => {
    (data as { reply?: () => void } | undefined)?.reply?.();
  });

  // ---- lifecycle ----

  /** The session's id; a session without one (in memory, before it is persisted) gets a per-instance id. */
  const instanceId = `instance-${randomUUID()}`;
  const sessionIdOf = (c: ExtensionContext): string => {
    try {
      return c.sessionManager.getSessionId() || instanceId;
    } catch {
      return instanceId;
    }
  };

  const detachSession = () => {
    const wasAttached = attached;
    // Invalidate saved/queued callbacks and drop the context before calling any session UI.
    attached = false;
    ctx = undefined;
    sessionGeneration++;
    if (wasAttached) reg.detach(sessionId);
    hostPillOff?.();
    hostPillOff = undefined;
    lastHostPill = undefined;
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = undefined;
    if (startupWake) clearImmediate(startupWake);
    startupWake = undefined;
    const off = unsubscribe;
    unsubscribe = undefined;
    hosts.clear();
    yieldedTo.clear();
    for (const w of [...waiters]) w.resolve("aborted");
    for (const owner of waitingMessages.keys()) emit(WORKING_MESSAGE_EVENT, { owner });
    for (const owner of waitingNames.keys()) emit("herdr:waiting", { active: false, id: owner });
    waitingMessages.clear();
    waitingNames.clear();
    const activeHolds = [...holds];
    holds.clear();
    try {
      off?.();
    } catch {
      // The subscription's owner may already be gone.
    }
    try {
      pill.dispose();
    } catch {
      // Invalidated UI must not prevent the remaining session cleanup.
    }
    if (wasAttached) emit(ACTIVITY_GONE, { id: section.id });
    releaseGuests();
    for (const id of activeHolds) emit("herdr:background", { active: false, id: `bg:${id}` });
  };

  pi.on("session_start", async (event, c) => {
    // A repeated start must retire the previous session even if its UI can no longer be disposed.
    detachSession();
    const generation = sessionGeneration;
    ctx = c;
    attached = true;
    lastStatus = undefined;
    holds.clear();
    sessionId = sessionIdOf(c);
    reg.attach(sessionId);
    if (event.reason !== "reload") reg.forgetEnded(sessionId);
    if (event.reason === "startup") {
      // Only a session with a UI adopts kept services; a headless one (an in-process planner) just cleans up.
      const adopted = reg.sweep(c.cwd, sessionId, c.hasUI);
      if (adopted.length && c.hasUI) c.ui.notify(`bg: adopted kept service${adopted.length > 1 ? "s" : ""} ${adopted.map((t) => t.name).join(", ")}`, "info");
    }
    hosts.clear();
    yieldedTo.clear();
    bindPill();
    offerSection();
    startHosting();
    unsubscribe = reg.subscribe((e) => {
      if (attached && generation === sessionGeneration && e.task.sessionId === sessionId) guarded(() => onTask(e));
    });
    oweFromState();
    // Once the session is set up; a queued callback from an earlier session is inert.
    startupWake = setImmediate(() => {
      if (!attached || generation !== sessionGeneration) return;
      startupWake = undefined;
      guarded(flushOwed);
    });
    herdrActive = false;
    emit("herdr:probe", {
      reply: () => {
        herdrActive = true;
      },
    });
    // The footer status only exists with a UI: a headless session has nothing to tick.
    if (c.hasUI) {
      statusTimer = setInterval(() => {
        if (generation === sessionGeneration) {
          guarded(updateStatus);
          guarded(redrawRows);
        }
      }, 1_000);
      statusTimer.unref?.();
    }
    refresh();
  });

  pi.on("turn_start", () => {
    indicatorRaised = false;
  });
  pi.on("agent_settled", (_event, c) => {
    lowerIndicator(c);
    flushOwed(c);
  });
  pi.on("session_compact", (_event, c) => flushOwed(c));

  // The user's next message dismisses failures and stops they have had a chance to see.
  pi.on("input", (event) => {
    if ((event as { source?: string }).source !== "interactive") return;
    dismissedAt = Date.now();
    refresh();
  });

  // pi-herdr listens for holds from the moment it loads, so they are never sent twice.
  pi.events.on("herdr:ready", () => {
    herdrActive = true;
  });

  pi.on("session_shutdown", async (event) => {
    const ending = sessionId;
    detachSession();
    try {
      if (event.reason !== "reload") await reg.killAll("session", undefined, ending);
    } finally {
      // Quitting: kept services stay listed for a later pi to adopt, even if killing failed.
      if (event.reason === "quit") reg.release(ending);
    }
  });

  // ---- tools ----

  pi.registerMessageRenderer<WakeDetails>("pi-bg", (message, { expanded }, theme) => {
    const content = typeof message.content === "string" ? message.content : message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
    return wakeView(content, message.details, expanded, theme, message.timestamp);
  });

  pi.registerTool({
    name: "bg_run",
    label: "Background",
    description:
      "Run a shell command in the background, in its own process group, with its output in a log file. kind=job for a finite command whose result you need: you are woken with its outcome when it exits. kind=service for something that keeps running (dev or notebook server, tunnel, watcher): set `ready` to a regex for the line that means it is up; you are woken once when it matches, or if it exits. Jobs and services stop when this pi session ends, except services with keep=true. Don't pipe through `tail`, `head` or similar; the log keeps the full output, `bg_wait` returns its end, and `bg_logs` with `grep` finds the rest.",
    promptSnippet: "Run long commands (jobs) or servers (services) in the background; wait on them with bg_wait",
    promptGuidelines: [
      "Use bg_run for commands that may take more than a minute (kind=job) and for anything that must keep running (kind=service); plain bash for the rest.",
      "Set heavy: true for a finite job that will put substantial local load on the host, such as a full browser suite, build, fit or large import, even if it may finish in under a minute. Heavy work queues across sessions. Leave CI watches, small checks and services unmarked.",
      "Set workers only to a real command-wide CPU limit including children; put supported worker flags in the command. For modest memory and disk with one CPU worker add bounded: true. Leave unrestricted fits, browser suites and unknown fan-out heavy without workers. Never remove heavy to skip the queue.",
      "After starting a job, keep doing other useful work. When nothing is left but the job's result, call bg_wait, or end your turn: a running job keeps the turn open until it ends and its outcome continues the turn; the user can still interrupt by typing.",
      "Never poll a background task with sleep loops or repeated bg_logs calls: bg_wait or the wake-up message tells you when it ends.",
      "Use keep=true only for a service the user works in themselves (a notebook or dev server they have open) that should outlive this pi session.",
      `Progress shows on its own for standard bars (${CATALOGUE.map((f) => f.name).join(", ")}). When another command prints countable progress, set bg_run's progress to a preset or regex; in a script you write for bg_run, report it with \`echo "$done/$total [note]" > "$PI_BG_PROGRESS"\`.`,
    ],
    parameters: RunParams,
    ...OWN_RESULT,
    renderCall(args, theme, context) {
      const a = args as { command?: string; kind?: string };
      return callRow(theme, context, "Background job", `${(a.command ?? "").replace(/\s+/gu, " ")} · ${a.kind === "service" ? "service" : "job"}`);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      const id = (result.details as { id?: string } | undefined)?.id;
      const activeTask = id ? reg.tasks.get(id) : undefined;
      if (id && !isPartial && activeTask && isActive(activeTask) && context?.invalidate) {
        liveRows.track(id, (context as { toolCallId?: string }).toolCallId ?? id, context.invalidate, () => {
          const t = reg.tasks.get(id);
          return t ? `${t.status}\0${taskState(t)}` : "";
        });
      }
      return runResultView(result as never, expanded, theme, () => (id ? reg.tasks.get(id) : undefined));
    },
    async execute(id, params, _signal, _onUpdate, c) {
      const kind = params.kind as Kind;
      if (params.ready && kind !== "service") throw new Error("`ready` is for services; a job wakes you when it exits.");
      if (params.ready) parsePattern(params.ready);
      if (params.keep && kind !== "service") throw new Error("`keep` is for services.");
      if (params.timeout && kind !== "job") throw new Error("`timeout` is for jobs; a service runs until it is stopped.");
      validateLoad(kind, params.heavy, params.bounded, params.workers);
      if (_signal?.aborted) throw new Error("Background task cancelled before submission.");
      // A marimo server without pi-marimo's help still gets a name and a ready line.
      const server = kind === "service" ? marimoServer(params.command) : undefined;
      const cwd = params.cwd ? path.resolve(c.cwd, params.cwd.replace(/^~(?=\/|$)/u, process.env.HOME ?? "~")) : c.cwd;
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`No such directory: ${cwd}`);
      const task = reg.start({
        command: params.command,
        name: params.name?.trim() || (server ? marimoName(server) : nameFromCommand(params.command)),
        displayName: params.name?.trim(),
        kind,
        cwd,
        sessionId,
        origin: "agent",
        ready: params.ready ?? (server ? MARIMO_READY : undefined),
        timeoutSec: params.timeout,
        keep: params.keep,
        progress: params.progress,
        heavy: params.heavy, bounded: params.bounded, workers: params.workers,
      });
      if (task.status === "queued") {
        refresh();
        return {
          ...text(`Queued ${task.name} (${task.kind} ${task.id}) · ${task.queueReason}. Log: ${task.logPath}\nUse bg_wait for the outcome or bg_kill to cancel. Execution timeout starts when the command starts.`),
          details: { id: task.id, status: "queued" as const },
        };
      }
      // A command that fails at once (a typo, a missing file) is reported here rather than as a wake-up.
      const { waiter, done } = waitFor({ targets: new Set([task.id]), any: false, silent: true }, STARTUP_WAIT_MS, undefined);
      await done;
      refresh();
      if (waiter.finished.length) return blocks([completedReport(`${task.name} (${task.kind} ${task.id}) ended at once.\n\n${report(task)}`)], id);
      const lines = [`Started ${task.name} (${task.kind} ${task.id}, pid ${task.pid}). Log: ${task.logPath}`];
      if (task.kind === "job") {
        lines.push(`You will be woken when it exits${task.timeoutSec ? ` (killed after ${task.timeoutSec}s)` : ""}. If nothing else is left to do, call bg_wait or end your turn: the turn stays open until the job ends.`);
      } else if (waiter.readied.length) {
        lines.push(`It is ready: ${task.readyLine}`);
      } else if (task.readyPattern) {
        lines.push(`You will be woken once when a log line matches /${task.readyPattern}/, or if it exits. bg_wait ${task.id} waits for that.`);
      } else {
        lines.push("You will be woken if it exits. Set `ready` next time to be told when it is up.");
      }
      if (task.keep) lines.push("It keeps running after this pi session ends.");
      if (task.progressSpec && task.progressSpec.toLowerCase() !== "none") lines.push(`Progress: ${FORMAT_NAMES.includes(task.progressSpec.toLowerCase()) ? `read as ${task.progressSpec.toLowerCase()} output` : `from log lines matching ${task.progressSpec}`}${task.progress ? `, now ${progressText(task)}` : ""}.`);
      return { ...text(lines.join("\n")), details: { id: task.id } };
    },
  });

  pi.registerTool({
    name: "bg_wait",
    label: "Wait",
    description: `Wait inside this turn for a background job to end (or a service to become ready, when named), then get its outcome and the end of its log. Without id, waits for whichever running job ends first. \`id\` may also name outside work other extensions report, such as \`marimo:<file>\` for a running marimo notebook (pi-marimo); for a marimo server that is up, with pi-marimo installed, its id waits for the notebook's running cells. Returns early when the user sends a message, on Esc, or after \`timeout\` seconds (default ${WAIT_DEFAULT_S}); the job keeps running and still wakes you when it ends.`,
    promptSnippet: "Wait for a background job (keeps the turn working)",
    parameters: WaitParams,
    ...OWN_RESULT,
    renderCall(args, theme, context) {
      const a = args as { id?: string };
      return callRow(theme, context, "Wait", a.id ? (reg.find(a.id, sessionId)?.name ?? a.id) : "next job");
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      const c = context as { isError?: boolean; toolCallId?: string; invalidate?: () => void } | undefined;
      // While it waits, the row shows what it waits on live (`↳ fit running · 45% ████░░░░ · 2:14`).
      const live = isPartial && c?.toolCallId ? waitRows.get(c.toolCallId) : undefined;
      if (live) {
        if (c?.invalidate) {
          for (const t of live.tasks()) {
            if (!isActive(t)) continue;
            liveRows.track(t.id, `wait:${c.toolCallId}`, c.invalidate, live.line);
          }
        }
        return waitResultView(theme, live.line);
      }
      // Reports keep the look of Pi's own tool output; a subagent's answer reads as Markdown.
      return reportResultView(result as never, expanded, theme, Boolean(c?.isError), "Wait");
    },
    async execute(id, params, signal, onUpdate, c) {
      const generation = sessionGeneration;
      const timeoutS = Math.min(Math.max(1, Math.round(params.timeout ?? WAIT_DEFAULT_S)), WAIT_MAX_S);
      const targets = new Set<string>();
      let any = false;
      if (params.id) {
        const x = findExternal(params.id);
        const t = x ? undefined : reg.find(params.id, sessionId);
        // A server that is up, with outside work an extension tied to it (a marimo kernel): wait for that.
        const tied = t && t.status === "running" && t.kind === "service" && (t.ready || !t.readyPattern) ? (noteOf(t)?.wait ?? []) : [];
        const tiedRunning = tied.map(findExternal).filter((e): e is External => e?.state === "running");
        const driver = x ? driverOf(x) : undefined;
        if (driver) {
          // Outside work a job drives: the job's end carries the output.
          targets.add(driver.id);
        } else if (x) {
          if (x.state !== "running") return blocks(consumeExternal(x), id);
          targets.add(x.id);
        } else if (!t) {
          const known = [...reg.list(sessionId).map((k) => `${k.id} ${k.name}`), ...[...externals.values()].filter((e) => e.state === "running").map((e) => e.id)];
          throw new Error(`No task or outside work matches "${params.id}". ${known.length ? `Known: ${known.join(", ")}.` : "Nothing is running."}`);
        } else if (!isActive(t)) {
          t.delivered = true;
          refresh();
          return blocks([completedReport(report(t))], id);
        } else if (tiedRunning.length) {
          for (const e of tiedRunning) targets.add(e.id);
        } else if (tied.length) {
          t.readyDelivered = true;
          return text(`${report(t)}\n\nNothing is running in it: ${noteOf(t)?.detail}.`);
        } else if (t.kind === "service" && t.ready) {
          t.readyDelivered = true;
          return text(report(t));
        } else {
          if (t.kind === "service" && !t.readyPattern) throw new Error(`${t.name} is a service without a ready pattern: there is nothing to wait for until it exits.`);
          targets.add(t.id);
        }
      } else {
        const jobs = agentJobs();
        if (!jobs.length) {
          const services = reg.running(sessionId).filter((t) => t.kind === "service");
          return text(`Nothing to wait for: no job is running.${services.length ? ` Services: ${services.map((t) => `${t.name} (${outcome(t)})`).join(", ")}.` : ""}`);
        }
        any = true;
      }
      const candidates = any ? agentJobs().map((t) => t.id) : [...targets].filter((target) => reg.tasks.has(target));
      if (c.hasPendingMessages()) {
        return text("Not waiting: messages are queued for you and arrive when your turn ends. End your turn to read them; running jobs keep going and wake you when they end.");
      }
      const names = () => (any ? agentJobs() : [...targets].map((id) => reg.tasks.get(id)).filter((t): t is Task => !!t));
      const what = () => {
        const ts = names();
        if (!ts.length) return [...targets].map((id) => externals.get(id)?.label ?? id).join(" · ") || "outside work";
        return ts.map((t) => t.name).join(" · ");
      };
      const started = Date.now();
      // The working message names what it waits on; the progress goes in the transcript row.
      const working = holdWorking(c, generation, what, what);
      const rowLine = () => {
        const ts = names();
        return ts.length ? ts.map((t) => taskState(t)).join(" · ") : what();
      };
      waitRows.set(id, { tasks: names, line: rowLine });
      let ticks = 0;
      let reason: Reason;
      let waiter: Waiter;
      let cancelWait: (() => void) | undefined;
      const reconcile = () => {
        if (!attached || generation !== sessionGeneration) return false;
        for (const taskId of candidates) {
          const t = reg.tasks.get(taskId);
          if (!t || t.sessionId !== sessionId) continue;
          if (!isActive(t)) {
            t.delivered = true;
            waiter.readied = waiter.readied.filter((ready) => ready.id !== t.id);
            if (!waiter.finished.some((finished) => finished.id === t.id)) waiter.finished.push(t);
          } else if (t.kind === "service" && t.ready) {
            t.readyDelivered = true;
            if (!waiter.finished.some((finished) => finished.id === t.id) && !waiter.readied.some((ready) => ready.id === t.id)) waiter.readied.push(t);
          }
        }
        return waiter.finished.length > 0 || waiter.readied.length > 0;
      };
      try {
        const waiting = waitFor({ targets, any, silent: false }, timeoutS * 1000, () => {
          if (reconcile()) return "done";
          if (!attached || generation !== sessionGeneration || signal?.aborted) return "aborted";
          if (c.hasPendingMessages()) return "message";
          if (++ticks % 4 === 0) working.set();
          return undefined;
        });
        waiter = waiting.waiter;
        if (reconcile()) waiter.resolve("done");
        cancelWait = () => waiter.resolve("aborted");
        guarded(() => working.set());
        try {
          onUpdate?.({ content: [{ type: "text", text: `Waiting on ${what()}` }], details: { waiting: true } });
        } catch {
          // No live row: the working message still says what it waits on.
        }
        guarded(refresh);
        reason = await waiting.done;
        if (reconcile()) reason = "done";
      } finally {
        cancelWait?.();
        guarded(() => working.release());
        waitRows.delete(id);
      }
      guarded(refresh);
      const out: Block[] = [];
      for (const t of waiter.finished) out.push(completedReport(report(t)));
      for (const t of waiter.readied) out.push({ text: report(t) });
      for (const x of waiter.externals) out.push(...consumeExternal(x));
      if (reason !== "done") {
        const still = names().filter(isActive).map((t) => `${t.name} (${[t.id, t.status === "queued" ? `queued: ${t.queueReason}` : runtime(t), progressText(t)].filter(Boolean).join(", ")})`);
        if (!any) for (const target of targets) {
          const x = externals.get(target);
          if (x?.state === "running") still.push(x.label);
        }
        const why =
          reason === "message"
            ? "Stopped waiting: the user sent a message."
            : reason === "aborted"
              ? "Stopped waiting: interrupted."
              : `Stopped waiting after ${elapsed(Date.now() - started)} (the timeout).`;
        out.push({ text: still.length ? `${why} Still running: ${still.join(", ")}. It wakes you when it ends; call bg_wait again to keep waiting.` : `${why} Nothing is still running.` });
      }
      if (waiter.extras.length) out.push({ text: `Also while you waited:\n${waiter.extras.map((e) => `- ${e.text}`).join("\n")}`, checkpoint: waiter.extras.find((e) => e.checkpoint)?.checkpoint });
      // One block per item for the renderer; plain ones are merged so the model reads them as before.
      const merged: Block[] = [];
      for (const b of out) {
        const last = merged.at(-1);
        if (last && !last.markdown && !b.markdown) {
          last.text = `${last.text}\n\n${b.text}`;
          last.checkpoint ??= b.checkpoint;
        } else merged.push({ ...b });
      }
      return blocks(merged, id);
    },
  });

  pi.registerTool({
    name: "bg_logs",
    label: "Logs",
    description: "Read a background task's log: its status, then the last lines (or the first, or only lines matching `grep`). Without id, lists every task.",
    promptSnippet: "Read a background task's log, or list the tasks",
    parameters: LogsParams,
    ...OWN_RESULT,
    renderCall(args, theme, context) {
      const a = args as { id?: string };
      return a.id ? callRow(theme, context, "Task log", reg.find(a.id, sessionId)?.name ?? a.id) : callRow(theme, context, "Tasks");
    },
    renderResult(result, { expanded }, theme, context) {
      const c = context as { isError?: boolean } | undefined;
      return reportResultView(result as never, expanded, theme, Boolean(c?.isError), "Task log");
    },
    async execute(_id, params) {
      if (!params.id) {
        const tasks = reg.list(sessionId);
        const tied = new Set<string>();
        const lines = tasks.map((t) => {
          const note = noteOf(t);
          if (!note) return taskLine(t);
          for (const id of note.wait) tied.add(findExternal(id)?.id ?? id);
          return `${taskLine(t)}\n    ${note.detail}${note.wait.length ? ` (bg_wait ${t.id} waits for ${note.wait.join(", ")})` : ""}`;
        });
        for (const x of externals.values()) if (x.state === "running" && !tied.has(x.id)) lines.push(`${x.id}  ${x.label}  outside work  running`);
        return text(lines.length ? lines.join("\n") : "No background tasks.");
      }
      const t = reg.find(params.id, sessionId);
      if (!t) throw new Error(`No task matches "${params.id}".`);
      const n = Math.min(Math.max(1, Math.round(params.lines ?? LOGS_DEFAULT)), LOGS_MAX);
      const lines = params.grep ? grep(t.logPath, parsePattern(params.grep), n) : params.head ? head(t.logPath, n) : tail(t.logPath, n);
      if (!isActive(t)) t.delivered = true;
      const { text: body, dropped } = bounded(lines, LOGS_BYTES);
      const what = params.grep ? `lines matching ${params.grep}` : params.head ? "first lines" : "last lines";
      const shown = lines.length - dropped;
      return text(`${header(t)}\nLog: ${t.logPath}\n\n${shown ? `${shown} ${what}${dropped ? ` (${dropped} more cut for length)` : ""}:\n${body}` : `No ${what}.`}`);
    },
  });

  const stopTask = async (t: Task, by: "agent" | "user") => {
    await reg.kill(t.id, by);
    emit("bg:killed", { id: t.id, command: t.command, cwd: t.cwd });
    refresh();
  };

  pi.registerTool({
    name: "bg_kill",
    label: "Stop",
    description: "Cancel a queued background job before it starts, or stop a running task (SIGTERM to its process group, then SIGKILL after 3 seconds).",
    promptSnippet: "Stop a background task",
    parameters: KillParams,
    ...OWN_RESULT,
    renderCall(args, theme, context) {
      const a = args as { id?: string };
      return callRow(theme, context, "Stop", a.id ? (reg.find(a.id, sessionId)?.name ?? a.id) : "");
    },
    renderResult(result, { expanded }, theme, context) {
      const c = context as { isError?: boolean } | undefined;
      return reportResultView(result as never, expanded, theme, Boolean(c?.isError), "Stop");
    },
    async execute(_id, params) {
      const t = reg.find(params.id, sessionId);
      if (!t) throw new Error(`No task matches "${params.id}".`);
      if (!isActive(t)) {
        t.delivered = true;
        return text(`${t.name} (${t.id}) already ended: ${timedOutcome(t)}.`);
      }
      const wasQueued = t.status === "queued";
      await stopTask(t, "agent");
      if (wasQueued) return text(`Cancelled ${t.name} (${t.id}) before it started.`);
      const note = marimoNote(t.command);
      const last = tail(t.logPath, 10);
      return text([`Stopped ${t.name} (${t.id}) after ${runtime(t)}.`, note, last.length ? `Last lines:\n${bounded(last, 3_000).text}` : undefined].filter(Boolean).join("\n\n"));
    },
  });

  /** The end of a task's log, bounded for a view or a notice. */
  const outputTail = (t: Task) => bounded(tail(t.logPath, OUTPUT_LINES), OUTPUT_BYTES).text;

  /**
   * Stop asked for from a remote surface (`--ask`): confirm, then read each task again, so one
   * that ended, or a session that was replaced while the question was open, is left alone.
   */
  const confirmStop = async (c: ExtensionContext, targets: Task[]) => {
    const generation = sessionGeneration;
    const what = targets.length === 1 ? `${targets[0]!.name} (${targets[0]!.id})` : `${targets.length} background tasks`;
    const detail = targets.map((t) => `${t.name}: ${t.command.slice(0, 120)}`).join("\n");
    if (!(await c.ui.confirm(`Stop ${what}?`, detail))) return;
    if (generation !== sessionGeneration || sessionIdOf(c) !== sessionId) return c.ui.notify("bg: the session changed; nothing stopped.", "warning");
    const still = targets.map((t) => reg.find(t.id, sessionId)).filter((t): t is Task => t !== undefined && isActive(t));
    if (!still.length) return c.ui.notify(`bg: ${what} already ended; nothing stopped.`, "info");
    await Promise.all(still.map((t) => stopTask(t, "user")));
    c.ui.notify(`bg: stopped ${still.map((t) => t.name).join(", ")}`, "info");
  };

  /** Takes `--ask` off the end of a command's arguments. */
  const takeAsk = (value: string) => {
    const rest = value.replace(/(^|\s+)--ask$/u, "");
    return { ask: rest !== value, rest };
  };

  // ---- the dialog and its commands ----

  const openLog = async (ui: ExtensionContext["ui"], t: Task) => {
    await ui.custom<void>(
      (tui, theme, _kb, done) => new LogViewer(tui as any, theme as any, t, isActive(t) ? () => void stopTask(t, "user") : undefined, () => done(undefined)),
      FULL_SCREEN,
    );
  };

  const startUserTask = (c: ExtensionContext, command: string, source?: Task) => {
    const t = reg.start({
      command, name: source?.name ?? nameFromCommand(command), displayName: source?.displayName,
      kind: "job", cwd: source?.cwd ?? c.cwd, sessionId, origin: "user",
      heavy: source?.requestedAt !== undefined, bounded: source?.demand?.load === "bounded", workers: source?.demand?.workers,
      timeoutSec: source?.timeoutSec, progress: source?.progressSpec,
    });
    t.delivered = true;
    refresh();
    c.ui.notify(`bg: ${t.status === "queued" ? "queued" : "started"} ${t.name} (${t.id})`, "info");
    return t;
  };

  const follow = (c: Pick<ExtensionContext, "ui">, t: Task) =>
    emit("herdr:split", {
      command: `tail -n 200 -F ${JSON.stringify(t.logPath)}`,
      cwd: t.cwd,
      done: (ok: boolean, message: string) => {
        if (!ok) c.ui.notify(`bg: ${message}`, "warning");
      },
    });

  /** The background-tasks dialog; after an entry's view closes, back to the list on that entry. */
  const openDialog = async (ui: ExtensionContext["ui"], openHost = false) => {
    let initialKey: string | undefined;
    const generation = sessionGeneration;
    const activity = reg.hostActivity?.();
    for (;;) {
      const sections = () => [section, ...others.values()];
      const picked: DialogResult = await ui.custom<DialogResult>(
        (tui, theme, _kb, done) => new TasksDialog(tui as any, theme as any, {
          sections, ownId: section.id, canFollow: herdrActive, initialKey,
          host: activity && {
            initial: openHost, ownKey: ownerKey(sessionId),
            read: () => generation === sessionGeneration ? activity.current() : undefined,
            subscribe: (change) => activity.subscribe(() => { if (generation === sessionGeneration) change(); }),
          },
        }, done),
        FULL_SCREEN,
      );
      if (!picked || generation !== sessionGeneration) return;
      openHost = false;
      initialKey = stableKey(picked.kind === "open" ? picked.section.id : section.id, picked.key);
      if (picked.kind === "open") {
        // Another source's view (pi-subagents' conversation) may fail; the dialog comes back regardless.
        try {
          await picked.section.open(picked.key, ui);
        } catch {
          // Shown nothing; back to the list.
        }
      }
      else if (picked.kind === "rerun") {
        const t = reg.find(picked.key, sessionId);
        if (t && ctx) initialKey = stableKey(section.id, startUserTask(ctx, t.command, t).id);
      } else if (picked.kind === "follow") {
        const t = reg.find(picked.key, sessionId);
        if (t) follow({ ui }, t);
        return;
      }
    }
  };

  const tasksCommand = {
    description: "Background tasks (also /bashes, /ps, /bg): `host` shows the read-only host queue; `run <command>` starts one, `output <id>` shows its log, `kill <id>` stops one, `clear` hides ended ones",
    getArgumentCompletions: (prefix: string) => {
      const subs = ["host", "run ", "output ", "kill ", "clear"].filter((x) => x.startsWith(prefix));
      return subs.length ? subs.map((x) => ({ value: x, label: x.trim() })) : null;
    },
    handler: async (args: string, c: ExtensionContext) => {
      const [sub, ...rest] = args.trim().split(/\s+/u);
      const arg = args.trim().slice((sub ?? "").length).trim();
      if (sub === "run") {
        if (!arg) return c.ui.notify("Usage: /tasks run <command>", "warning");
        startUserTask(c, arg);
        return;
      }
      if (sub === "output") {
        const t = reg.find(rest.join(" "), sessionId);
        if (!t) return c.ui.notify(`No task matches "${arg}".`, "warning");
        if (c.mode === "tui") return openLog(c.ui, t);
        return c.ui.notify(`${header(t)}\n${outputTail(t) || "No output yet."}`, "info");
      }
      if (sub === "kill") {
        const { ask, rest: ref } = takeAsk(rest.join(" "));
        const t = reg.find(ref, sessionId);
        if (!t || !isActive(t)) return c.ui.notify(`No active task matches "${takeAsk(arg).rest}".`, "warning");
        if (ask) return confirmStop(c, [t]);
        await stopTask(t, "user");
        return c.ui.notify(`bg: stopped ${t.name}`, "info");
      }
      if (sub === "clear") {
        let ended = reg.list(sessionId).filter((t) => !isActive(t));
        if (takeAsk(arg).ask && ended.length) {
          const generation = sessionGeneration;
          if (!(await c.ui.confirm(`Clear ${ended.length} ended task${ended.length === 1 ? "" : "s"}?`, ended.map((t) => t.name).join("\n")))) return;
          if (generation !== sessionGeneration || sessionIdOf(c) !== sessionId) return c.ui.notify("bg: the session changed; nothing cleared.", "warning");
          // Only what the question listed, and only what is still ended and ours.
          const asked = new Set(ended.map((t) => t.id));
          ended = reg.list(sessionId).filter((t) => asked.has(t.id) && !isActive(t));
        }
        for (const t of ended) reg.cleared.add(t.id);
        refresh();
        const n = ended.length;
        return c.ui.notify(n ? `Cleared ${n} ended task${n === 1 ? "" : "s"}.` : "Nothing to clear.", "info");
      }
      if (c.mode === "tui") return openDialog(c.ui, sub === "host");
      if (sub === "host") return c.ui.notify("Use the Host queue view in PiFi or the terminal.", "info");
      // Without the TUI: a plain list.
      const lines = reg.list(sessionId).map((t) => taskLine(t));
      c.ui.notify(lines.length ? lines.join("\n") : "No background tasks.", "info");
    },
  };
  // Claude Code's /tasks and /bashes, Codex's /ps, and our own /bg.
  for (const name of ["tasks", "bashes", "ps", "bg"]) pi.registerCommand(name, tasksCommand);

  // PiFi's web app shows the task list as a view instead of the TUI dialog.
  onWebCommand(pi, ["tasks", "bashes", "ps", "bg"], (_n, args) => args === "" || /^output\s+\S+$/u.test(args), (_n, args) => {
    const ref = args.replace(/^output\s*/u, "");
    if (!ref) return tasksWebView(reg.list(sessionId));
    const t = reg.find(ref, sessionId);
    if (!t) return { title: "Background tasks", body: webText(`No task matches "${ref}".`), actions: [{ label: "All tasks", command: "/tasks" }] };
    return taskWebView(t, outputTail(t));
  });

  // Codex's /stop: stop every background task this pi started (kept services from earlier sessions
  // stay). Other sources' work (subagents, notebooks, herdr children) is stopped from its own
  // commands or with x in /tasks, never from here.
  pi.registerCommand("stop", {
    description: "Stop a background task by id/name, or every background task this session started (not kept services from earlier sessions; subagents, notebooks and herdr children are stopped from /tasks or their own commands)",
    handler: async (args, c) => {
      const { ask, rest: target } = takeAsk(args.trim());
      const running = reg.active(sessionId).filter((t) => !t.adopted);
      if (target) {
        const match = running.find((t) => t.id === target || t.name === target);
        if (!match) return c.ui.notify(`No running background task matching ${target}.`, "warning");
        if (ask) return confirmStop(c, [match]);
        await stopTask(match, "user");
        c.ui.notify(`bg: stopped ${match.name}`, "info");
        return;
      }
      if (!running.length) return c.ui.notify("No background tasks running.", "info");
      if (ask) return confirmStop(c, running);
      await Promise.all(running.map((t) => stopTask(t, "user")));
      c.ui.notify(`bg: stopped ${running.length} task${running.length === 1 ? "" : "s"}`, "info");
    },
  });
}
