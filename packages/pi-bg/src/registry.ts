// The tasks and their processes. One registry per pi process, kept on globalThis so that tasks
// outlive `/reload`. Several sessions can live in one process (the main one, pi-plan-mode's
// in-process planners, which load pi-bg when given its tools), so every task carries its session
// and the session-scoped queries take a `sessionId`; `attach`/`detach` track the live sessions,
// and tasks of a session that is gone pass to the next session that attaches. A reload loads this module again, so the new code builds a new Registry that
// shares the old one's maps (tasks, processes, listeners...) and becomes its successor: process-exit
// handlers and timers started by the old instance hand over to the newest one.
//
// Each task runs `bash -c <command>` in its own process group, with stdout and stderr written
// straight to a log file, so output keeps flowing whatever pi does.
//
// `state/<pid>.json` (beside the logs) lists one pi process's running tasks, so a later pi can kill
// what a crashed one left behind and adopt services started with `keep`. Each process writes only
// its own file; a process that quits leaves its kept services in it, marked released.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Admission, type Claim } from "./admission.ts";
import type { Demand } from "./scheduling.ts";
import { HostActivity } from "./host-activity.ts";
import { LogFollower, logSize, parsePattern } from "./log.ts";
import { type Progress, ProgressTracker, percent, progressSpec } from "./progress.ts";

export { parsePattern };

export type Kind = "job" | "service";
export type Status = "queued" | "running" | "done" | "failed" | "killed" | "timeout";
export type Origin = "agent" | "user";

/** Validate tool and direct registry requests before allocating a log or ticket. */
export function validateLoad(kind: Kind, heavy?: boolean, bounded?: boolean, workers?: number): Demand | undefined {
  if (heavy && kind !== "job") throw new Error("`heavy` is for finite jobs.");
  if (bounded && !heavy) throw new Error("`bounded` requires a finite job with `heavy: true`.");
  if (workers !== undefined) {
    if (!heavy) throw new Error("`workers` requires a finite job with `heavy: true`.");
    if (!Number.isSafeInteger(workers) || workers < 1 || workers > 65535) throw new Error("workers must be an integer from 1 to 65535");
  }
  if (!heavy) return;
  return bounded ? { load: "bounded", workers: workers ?? 1 } : { load: "bulk", ...(workers !== undefined ? { workers } : {}) };
}

export interface Task {
  id: string;
  name: string;
  kind: Kind;
  command: string;
  cwd: string;
  logPath: string;
  /**
   * The session that owns it: the one that started it, or adopted it. Several sessions can share
   * one registry (an in-process planner session loads pi-bg too), each seeing only its own tasks.
   */
  sessionId: string;
  pid?: number;
  /** Private host activity identity and explicitly supplied label, never serialized. */
  activityId?: string;
  demand?: Demand;
  effectiveLoad?: Demand["load"];
  displayName?: string;
  /** Heavy work's enqueue time. */
  requestedAt?: number;
  /** 0 until the shell actually spawns. */
  startedAt: number;
  queueReason?: string;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  status: Status;
  /** A service whose `ready` pattern has matched. */
  ready: boolean;
  readyPattern?: string;
  timeoutSec?: number;
  /** A service left running when pi exits, for later sessions to adopt. */
  keep: boolean;
  origin: Origin;
  /** Who stopped it, when someone did. */
  killedBy?: "agent" | "user" | "session" | "timeout";
  /** The agent has (or is about to get) this task's outcome: no wake-up is owed. */
  delivered: boolean;
  /** The agent has been told the service is ready. */
  readyDelivered: boolean;
  /** A kept service started by an earlier pi: no child handle, liveness is polled. */
  adopted?: boolean;
  /** The line that matched `ready`. */
  readyLine?: string;
  /** The shell exited but processes it started are still running in its group. */
  strays?: boolean;
  /** bg_run's `progress`: `none`, a catalogue or preset name, or a regex (progress.ts). */
  progressSpec?: string;
  /** What is known of its progress (progress.ts); kept after it ends as its last value. */
  progress?: Progress;
}

export function isActive(t: Pick<Task, "status">): boolean {
  return t.status === "queued" || t.status === "running";
}

const orderedAt = (t: Task): number => t.requestedAt ?? t.startedAt;

export type TaskEvent = { type: "start" | "ready" | "end" | "change"; task: Task };

export interface StartOptions {
  command: string;
  name: string;
  displayName?: string;
  kind: Kind;
  cwd: string;
  sessionId: string;
  origin: Origin;
  ready?: string;
  timeoutSec?: number;
  keep?: boolean;
  progress?: string;
  heavy?: boolean;
  bounded?: boolean;
  workers?: number;
}

/** The file a task may write its progress to (`PI_BG_PROGRESS`), beside its log. */
export function progressPath(t: Pick<Task, "logPath">): string {
  return t.logPath.replace(/\.log$/u, "") + ".progress";
}

/** Log lines a poll feeds the progress tracker at most: only the latest matter. */
const PROGRESS_LINES = 500;
/** Where a progress follower built for a running task (after a reload, an adoption) starts. */
const PROGRESS_REWIND = 64 * 1024;
/** The end of a progress file that is read. */
const PROGRESS_FILE_BYTES = 4096;

interface ProgressWatch {
  tracker: ProgressTracker;
  follower: LogFollower;
  /** The progress file's size and mtime when last read; empty when it did not exist. */
  stamp: string;
}

/** What the display of progress depends on: a change to it is announced (a `change` event). */
const shownKey = (p: Progress | undefined) => (p ? `${p.source}|${percent(p)}|${p.note ?? ""}` : "");

interface StateEntry {
  id: string;
  name: string;
  kind: Kind;
  command: string;
  cwd: string;
  logPath: string;
  pid: number;
  startedAt: number;
  keep: boolean;
  ready: boolean;
  readyPattern?: string;
  progressSpec?: string;
  /** The owning pi quit and left this kept service for a later one. */
  released?: boolean;
  /** Only in the legacy single state.json. */
  owner?: number;
}

const POLL_MS = 500;
/** A running task's log is cut back to its last megabyte when it passes this size. */
export const MAX_LOG_BYTES = 64 * 1024 * 1024;
const KEEP_TAIL_BYTES = 1024 * 1024;
/** How often (in polls) running logs are checked against the cap. */
const SIZE_CHECK_POLLS = 20;
const KILL_GRACE_MS = 3_000;
const KEEP_LOG_DAYS = 7;

export function bgDir(): string {
  return process.env.PI_BG_DIR || path.join(os.homedir(), ".pi", "agent", "bg");
}

function stateDir(): string {
  return path.join(bgDir(), "state");
}

function shell(): string {
  return fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
}

/** Whether any process of the group led by `pid` is still alive. */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Signals a whole process group. Never a bare pid: a reused pid could belong to anything. */
function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // Already gone.
  }
}

const squash = (s: string) => s.replace(/\s+/gu, " ").trim();

/**
 * Whether `pid` still runs the task's command (`bash -c <command>`, or the command itself when bash
 * exec'd into it), so a pid reused by an unrelated process is never signalled.
 */
export function stillOurs(pid: number, command: string): boolean {
  let line: string;
  try {
    line = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  } catch {
    return false;
  }
  const want = squash(command).slice(0, 40);
  return want.length > 0 && squash(line).includes(want);
}

/**
 * The Git checkout `dir` belongs to: the nearest folder at or above it holding `.git` (a folder in
 * a main checkout, a file in a linked worktree or submodule); undefined outside Git.
 */
export function checkoutRoot(dir: string): string | undefined {
  let current = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export class Registry {
  readonly tasks = new Map<string, Task>();
  private readonly procs = new Map<string, ChildProcess>();
  private readonly followers = new Map<string, { follower: LogFollower; re: RegExp }>();
  private readonly timeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pending = new Map<string, { controller: AbortController; settled?: Promise<void> }>();
  private readonly claims = new Map<string, Claim>();

  private activity: HostActivity | undefined;
  private readonly finishingActivity = new Map<string, Task>();

  constructor(
    private readonly admission: Pick<Admission, "acquire"> = new Admission(),
    private readonly createActivity?: () => HostActivity,
  ) {}

  hostActivity(): HostActivity | undefined {
    try { return this.activity ??= this.createActivity?.(); }
    catch { return undefined; }
  }

  private observe(fn: (activity: HostActivity) => void): void {
    try { if (this.activity) fn(this.activity); }
    catch { /* Observation cannot change job lifecycle or admission. */ }
  }
  /**
   * Progress watchers of running tasks. Not taken over on a reload: the new code builds its own,
   * starting near the log's end.
   */
  private readonly progress = new Map<string, ProgressWatch>();
  private readonly listeners = new Set<(e: TaskEvent) => void>();
  /** Process groups of ended tasks that still have members, killed when the session ends. */
  private readonly strays = new Set<number>();
  private poller: ReturnType<typeof setInterval> | undefined;
  private polls = 0;
  /** The registry that took over after a reload; handlers started here hand over to it. */
  private successor: Registry | undefined;
  /** Ended tasks hidden from lists (`/tasks clear`, `x` in the dialog). */
  readonly cleared = new Set<string>();
  /** Sessions of this process with a pi-bg instance attached. */
  private readonly live = new Set<string>();
  /** Sessions that quit: their kept services are released in the state file for a later pi. */
  private readonly released = new Set<string>();

  /** The newest registry (this one, or the one that took over after a reload). */
  private latest(): Registry {
    let r: Registry = this;
    while (r.successor && r.successor !== r) r = r.successor;
    return r;
  }

  /**
   * Takes over the state of a registry built by an earlier load of this module (before a reload):
   * the same maps, so its pending process-exit handlers and timers keep working on them.
   */
  adopt(old: unknown): void {
    const o = old as Record<string, unknown>;
    const self = this as unknown as Record<string, unknown>;
    for (const key of ["tasks", "procs", "followers", "timeouts", "pending", "claims", "finishingActivity"]) if (o[key] instanceof Map) self[key] = o[key];
    for (const key of ["listeners", "cleared", "strays", "live", "released"]) if (o[key] instanceof Set) self[key] = o[key];
    if (o.activity) self.activity = o.activity;
    // One poller: the new code's.
    if (o.poller) clearInterval(o.poller as ReturnType<typeof setInterval>);
    o.poller = undefined;
    o.successor = this;
    if (this.running().length || this.claims.size || this.finishingActivity.size) this.ensurePoller();
  }

  subscribe(fn: (e: TaskEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: TaskEvent["type"], task: Task): void {
    if (task.activityId && type === "change") this.observe((activity) => activity.changed(task));
    for (const fn of [...this.listeners]) {
      try {
        fn({ type, task });
      } catch {
        // A listener must not break the registry.
      }
    }
  }

  /**
   * A session's pi-bg instance is up. Tasks of sessions that are gone (a /new in this process, a
   * planner disposed without a shutdown) pass to it: kept services, now the user's and owing no
   * wake-up; ended tasks are forgotten; anything else still running is left to end on its own.
   */
  attach(sessionId: string): void {
    this.live.add(sessionId);
    for (const [id, t] of this.tasks) {
      if (t.sessionId === sessionId || this.live.has(t.sessionId)) continue;
      if (!isActive(t) && !this.claims.has(id)) this.tasks.delete(id);
      else if (t.keep) {
        t.sessionId = sessionId;
        t.delivered = true;
        t.readyDelivered = true;
        t.origin = "user";
      }
    }
  }

  detach(sessionId: string): void {
    this.live.delete(sessionId);
  }

  /** All tasks, or one session's, when `sessionId` is given. */
  private of(sessionId?: string): Task[] {
    const all = [...this.tasks.values()];
    return sessionId === undefined ? all : all.filter((t) => t.sessionId === sessionId);
  }

  list(sessionId?: string): Task[] {
    return this.of(sessionId).filter((t) => !this.cleared.has(t.id)).sort((a, b) => orderedAt(a) - orderedAt(b));
  }

  active(sessionId?: string): Task[] {
    return this.of(sessionId).filter(isActive).sort((a, b) => orderedAt(a) - orderedAt(b));
  }

  running(sessionId?: string): Task[] {
    return this.of(sessionId).filter((t) => t.status === "running").sort((a, b) => a.startedAt - b.startedAt);
  }

  /** By id, by id prefix, or by name (the most recent task with it). */
  find(ref: string, sessionId?: string): Task | undefined {
    const r = ref.trim();
    if (!r) return undefined;
    const exact = this.tasks.get(r);
    if (exact) return sessionId === undefined || exact.sessionId === sessionId ? exact : undefined;
    const all = this.of(sessionId).sort((a, b) => orderedAt(b) - orderedAt(a));
    const byName = all.find((t) => t.name === r);
    if (byName) return byName;
    const byPrefix = all.filter((t) => t.id.startsWith(r));
    return byPrefix.length === 1 ? byPrefix[0] : undefined;
  }

  private newId(): string {
    for (;;) {
      const id = randomBytes(3).toString("hex").slice(0, 5);
      if (!this.tasks.has(id) && !/^\d+$/u.test(id)) return id;
    }
  }

  start(o: StartOptions): Task {
    const demand = validateLoad(o.kind, o.heavy, o.bounded, o.workers);
    const id = this.newId();
    const dir = path.join(bgDir(), o.sessionId || "no-session");
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, `${id}.log`);
    const re = o.ready ? parsePattern(o.ready) : undefined;
    // Throws on an unusable regex, before anything starts.
    const spec = progressSpec(o.progress);
    const task: Task = {
      id,
      name: o.name,
      kind: o.kind,
      command: o.command,
      cwd: o.cwd,
      logPath,
      sessionId: o.sessionId,
      startedAt: o.heavy ? 0 : Date.now(),
      status: o.heavy ? "queued" : "running",
      ...(demand ? { demand, requestedAt: Date.now(), queueReason: o.bounded ? "bounded: waiting for host capacity" : "waiting for host capacity" } : {}),
      ready: false,
      readyPattern: o.ready,
      timeoutSec: o.kind === "job" ? o.timeoutSec : undefined,
      keep: o.kind === "service" && Boolean(o.keep),
      origin: o.origin,
      delivered: false,
      readyDelivered: false,
      ...(o.progress?.trim() ? { progressSpec: o.progress.trim() } : {}),
    };
    if (o.heavy) fs.closeSync(fs.openSync(logPath, "a", 0o600));
    if (o.kind === "job") {
      task.activityId = randomUUID();
      this.hostActivity();
      task.displayName = o.displayName;
      this.observe((activity) => activity.track(task, o.displayName));
    }
    if (o.heavy) {
      this.tasks.set(id, task);
      const request = { controller: new AbortController(), settled: undefined as Promise<void> | undefined };
      this.pending.set(id, request);
      this.emit("start", task);
      request.settled = this.admit(task, request.controller, spec);
    } else {
      try { this.launch(task, spec, re); }
      catch (err) {
        if (task.activityId) this.observe((activity) => activity.ended(task));
        throw err;
      }
      if (task.activityId) this.observe((activity) => activity.changed(task));
      this.emit("start", task);
    }
    return task;
  }

  private async admit(task: Task, controller: AbortController, spec: ReturnType<typeof progressSpec>): Promise<void> {
    let claim: Claim | undefined;
    let launched = false;
    try {
      claim = await this.admission.acquire(controller.signal, (reason) => {
        if (task.status !== "queued" || task.queueReason === reason) return;
        task.queueReason = reason;
        this.latest().emit("change", task);
      }, task.demand, task.activityId);
      if (controller.signal.aborted || task.status !== "queued") return;
      const reg = this.latest();
      task.effectiveLoad = claim.effectiveLoad;
      reg.launch(task, spec, undefined, claim);
      launched = true;
      claim.releaseAdmission();
      reg.emit("change", task);
    } catch (err) {
      if (task.status === "queued" && !controller.signal.aborted) {
        this.latest().cannotStart(task, err);
      }
    } finally {
      if (!launched && claim) {
        claim.releaseSlot();
        claim.releaseAdmission();
      }
      this.latest().pending.delete(task.id);
    }
  }

  private cannotStart(task: Task, err: unknown): void {
    try {
      fs.appendFileSync(task.logPath, `\n[pi-bg] could not start: ${err instanceof Error ? err.message : String(err)}\n`);
    } catch {
      // The outcome must still be delivered if the log became unwritable.
    }
    this.finish(task.id, 127, null);
  }

  private launch(task: Task, spec: ReturnType<typeof progressSpec>, re?: RegExp, claim?: Claim): void {
    const { id, cwd, command, logPath } = task;
    const fd = fs.openSync(logPath, "a", 0o600);
    let child: ChildProcess;
    try {
      child = spawn(shell(), ["-c", command], {
        cwd,
        detached: true,
        stdio: claim ? ["ignore", fd, fd, claim.fd] : ["ignore", fd, fd],
        env: { ...process.env, PI_BG_TASK_ID: id, PI_BG_PROGRESS: progressPath(task) },
      });
    } finally {
      fs.closeSync(fd);
    }
    task.pid = child.pid;
    task.startedAt = Date.now();
    delete task.queueReason;
    task.status = "running";
    this.tasks.set(id, task);
    this.procs.set(id, child);
    if (claim) this.claims.set(id, claim);
    child.unref();
    child.on("error", (err) => this.latest().cannotStart(task, err));
    child.on("exit", (code, signal) => this.latest().finish(id, code, signal));
    if (re) this.followers.set(id, { follower: new LogFollower(logPath), re });
    this.progress.set(id, { tracker: new ProgressTracker(spec), follower: new LogFollower(logPath), stamp: "" });
    if (task.timeoutSec && task.timeoutSec > 0) {
      const t = setTimeout(() => void this.latest().kill(id, "timeout"), task.timeoutSec * 1000);
      t.unref?.();
      this.timeouts.set(id, t);
    }
    this.ensurePoller();
    this.persist();
  }

  private ensurePoller(): void {
    if (this.poller) return;
    this.poller = setInterval(() => this.poll(), POLL_MS);
    this.poller.unref?.();
  }

  /** Ready patterns, progress, the liveness of adopted services, and the log size cap. */
  poll(): void {
    if (++this.polls % SIZE_CHECK_POLLS === 0) this.capLogs();
    this.pollProgress();
    for (const [id, w] of this.followers) {
      const task = this.tasks.get(id);
      if (!task || task.status !== "running" || task.ready) {
        this.followers.delete(id);
        continue;
      }
      for (const line of w.follower.read()) {
        w.re.lastIndex = 0;
        if (w.re.test(line)) {
          this.markReady(task, line);
          break;
        }
      }
    }
    for (const task of this.tasks.values()) {
      if (task.adopted && task.status === "running" && task.pid && !groupAlive(task.pid)) this.finish(task.id, null, null);
    }
    for (const [id, claim] of this.claims) {
      const task = this.tasks.get(id);
      if (task?.status === "running" || (task?.pid && groupAlive(task.pid))) continue;
      claim.releaseSlot();
      this.claims.delete(id);
    }
    for (const [id, task] of this.finishingActivity) {
      if (task.pid && groupAlive(task.pid)) continue;
      this.finishingActivity.delete(id);
      this.observe((activity) => activity.ended(task));
    }
    if (!this.followers.size && !this.running().length && !this.claims.size && !this.finishingActivity.size) {
      if (this.poller) clearInterval(this.poller);
      this.poller = undefined;
    }
  }

  /**
   * Cuts a running task's log back to its last megabyte once it passes 64 MB. The cut tail goes back
   * through an appending descriptor, so a line the task writes meanwhile lands beside it instead of
   * being overwritten; a ready pattern's follower starts over at the cut.
   */
  capLogs(max = MAX_LOG_BYTES, keep = KEEP_TAIL_BYTES): void {
    for (const t of this.tasks.values()) {
      if (t.status !== "running") continue;
      const size = logSize(t.logPath);
      if (size <= max) continue;
      try {
        const fd = fs.openSync(t.logPath, "r");
        let text: string;
        try {
          const buf = Buffer.alloc(Math.min(keep, size));
          fs.readSync(fd, buf, 0, buf.length, size - buf.length);
          text = buf.toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
        const tailStart = text.indexOf("\n") + 1;
        fs.truncateSync(t.logPath, 0);
        fs.appendFileSync(t.logPath, `[pi-bg] log cut at ${Math.round(max / 1024 / 1024)} MB; earlier output dropped\n${text.slice(tailStart)}`);
      } catch {
        // Leave it; the next check tries again.
      }
    }
  }

  /** Feeds every running task's progress tracker what is new, and announces a visible change. */
  pollProgress(now = Date.now()): void {
    for (const id of [...this.progress.keys()]) {
      if (this.tasks.get(id)?.status !== "running") this.progress.delete(id);
    }
    for (const t of this.tasks.values()) {
      if (t.status !== "running") continue;
      const w = this.watch(t);
      if (!w) continue;
      const before = shownKey(t.progress);
      try {
        this.feedProgress(t, w, now, false);
      } catch {
        // A log or progress file that cannot be read now: next poll.
      }
      if (shownKey(t.progress) !== before) this.emit("change", t);
    }
  }

  /** A running task's progress watcher, built when missing (after a reload or an adoption). */
  private watch(t: Task): ProgressWatch | undefined {
    const have = this.progress.get(t.id);
    if (have) return have;
    let spec: ReturnType<typeof progressSpec>;
    try {
      spec = progressSpec(t.progressSpec);
    } catch {
      spec = "none";
    }
    const w = { tracker: new ProgressTracker(spec), follower: new LogFollower(t.logPath, logSize(t.logPath) - PROGRESS_REWIND), stamp: "" };
    this.progress.set(t.id, w);
    return w;
  }

  private feedProgress(t: Task, w: ProgressWatch, now: number, final: boolean): void {
    const lines = w.follower.readRaw();
    for (const line of lines.slice(-PROGRESS_LINES)) w.tracker.line(line, now);
    if (final) {
      const rest = w.follower.pending();
      if (rest) w.tracker.line(rest, now);
    } else w.tracker.pending(w.follower.pending(), now);
    const file = progressPath(t);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    const stamp = st ? `${st.size}:${st.mtimeMs}` : "";
    if (stamp !== w.stamp) {
      w.stamp = stamp;
      if (!st) w.tracker.file(undefined, now);
      else {
        const fd = fs.openSync(file, "r");
        try {
          const len = Math.min(st.size, PROGRESS_FILE_BYTES);
          const buf = Buffer.alloc(len);
          const n = fs.readSync(fd, buf, 0, len, st.size - len);
          w.tracker.file(buf.subarray(0, n).toString("utf8"), now);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    t.progress = w.tracker.current(now);
  }

  private markReady(task: Task, line: string): void {
    if (task.ready) return;
    task.ready = true;
    task.readyLine = line;
    this.followers.delete(task.id);
    this.persist();
    this.emit("ready", task);
  }

  private finish(id: string, code: number | null, signal: NodeJS.Signals | null): void {
    const task = this.tasks.get(id);
    if (!task || !isActive(task)) return;
    // Read the last of the log before deciding about readiness, in case the line came at the end.
    const w = this.followers.get(id);
    if (w && !task.ready) {
      for (const line of w.follower.flush()) {
        w.re.lastIndex = 0;
        if (w.re.test(line)) {
          task.ready = true;
          task.readyLine = line;
          break;
        }
      }
    }
    this.followers.delete(id);
    // The last of its progress, kept as the value it ended at.
    const pw = this.progress.get(id);
    if (pw) {
      try {
        this.feedProgress(task, pw, Date.now(), true);
      } catch {
        // Keep what was known.
      }
    }
    this.progress.delete(id);
    const t = this.timeouts.get(id);
    if (t) clearTimeout(t);
    this.timeouts.delete(id);
    this.procs.delete(id);
    task.endedAt = Date.now();
    task.exitCode = code;
    task.signal = signal;
    // A command that exited 0 on its own finished, even if a stop or timeout raced it.
    task.status = code === 0 ? "done" : task.killedBy === "timeout" ? "timeout" : task.killedBy ? "killed" : "failed";
    // The shell is gone; anything it left running in its group (`npm run dev &`) is killed at session end.
    if (task.pid && !task.adopted && groupAlive(task.pid)) {
      task.strays = true;
      this.strays.add(task.pid);
    } else {
      this.claims.get(id)?.releaseSlot();
      this.claims.delete(id);
    }
    delete task.queueReason;
    if (task.activityId) {
      if (task.strays) {
        this.finishingActivity.set(id, task);
        this.observe((activity) => activity.changed(task));
      } else this.observe((activity) => activity.ended(task));
    }
    this.persist();
    this.emit("end", task);
  }

  /** SIGTERM to the task's process group, then SIGKILL after a grace period. Resolves once it ended. */
  async kill(id: string, by: NonNullable<Task["killedBy"]>, graceMs = KILL_GRACE_MS): Promise<void> {
    const task = this.tasks.get(id);
    if (!task || !isActive(task)) return;
    task.killedBy ??= by;
    if (task.status === "queued") {
      const request = this.pending.get(id);
      request?.controller.abort();
      this.finish(id, null, null);
      await request?.settled;
      return;
    }
    if (!task.pid) return;
    const pid = task.pid;
    signalGroup(pid, "SIGTERM");
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && groupAlive(pid)) await new Promise((r) => setTimeout(r, 50));
    const forced = groupAlive(pid);
    if (forced) signalGroup(pid, "SIGKILL");
    if (task.status === "running") {
      // The shell's exit event normally lands first; adopted tasks have none.
      const until = Date.now() + 1_000;
      while (task.status === "running" && Date.now() < until && this.procs.has(id)) await new Promise((r) => setTimeout(r, 20));
      if (task.status === "running") this.finish(id, null, forced ? "SIGKILL" : "SIGTERM");
    }
    this.strays.delete(pid);
  }

  /**
   * Kill every running task except kept services (one session's, or all), and what ended tasks
   * left behind; used when a session ends. Strays go with the last session: they are not tied to one.
   */
  async killAll(by: NonNullable<Task["killedBy"]>, graceMs = 1_000, sessionId?: string): Promise<void> {
    const last = sessionId === undefined || this.live.size <= (this.live.has(sessionId) ? 1 : 0);
    const strays = last ? [...this.strays] : [];
    if (last) this.strays.clear();
    for (const pgid of strays) signalGroup(pgid, "SIGTERM");
    await Promise.all(this.active(sessionId).filter((t) => !t.keep).map((t) => this.kill(t.id, by, graceMs)));
    for (const pgid of strays) if (groupAlive(pgid)) signalGroup(pgid, "SIGKILL");
  }

  /** Forget ended tasks: used when the session changes. Kept services stay, owing the new session nothing. */
  forgetEnded(sessionId?: string): void {
    for (const [id, t] of this.tasks) {
      if (sessionId !== undefined && t.sessionId !== sessionId) continue;
      if (!isActive(t) && !this.claims.has(id)) this.tasks.delete(id);
      else if (t.keep) {
        t.delivered = true;
        t.readyDelivered = true;
        t.origin = "user";
      }
    }
  }

  // ---- state files ----

  private ownStatePath(): string {
    return path.join(stateDir(), `${process.pid}.json`);
  }

  private static readEntries(file: string): StateEntry[] {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  private static writeEntries(file: string, entries: StateEntry[]): void {
    try {
      if (!entries.length) {
        fs.rmSync(file, { force: true });
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`);
      fs.renameSync(tmp, file);
    } catch {
      // Best effort: losing it only loses crash cleanup and adoption.
    }
  }

  private entryOf(t: Task, released = false): StateEntry {
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      command: t.command,
      cwd: t.cwd,
      logPath: t.logPath,
      pid: t.pid as number,
      startedAt: t.startedAt,
      keep: t.keep,
      ready: t.ready,
      readyPattern: t.readyPattern,
      ...(t.progressSpec ? { progressSpec: t.progressSpec } : {}),
      ...(released ? { released: true } : {}),
    };
  }

  /**
   * Rewrites this process's state file: its running tasks. A session that quit leaves only its
   * kept services, released for a later pi; the rest of its tasks are being killed.
   */
  persist(): void {
    Registry.writeEntries(
      this.ownStatePath(),
      this.running()
        .filter((t) => t.pid && (!this.released.has(t.sessionId) || t.keep))
        .map((t) => this.entryOf(t, this.released.has(t.sessionId))),
    );
  }

  /** A session (or every one) ends for good (quit): leave its kept services in the state file, released for a later pi. */
  release(sessionId?: string): void {
    if (sessionId === undefined) for (const t of this.tasks.values()) this.released.add(t.sessionId);
    else this.released.add(sessionId);
    this.persist();
  }

  /**
   * At startup: kill what crashed pi processes left running, adopt kept services under `cwd`, and
   * delete logs older than a week that nothing references. A pid is only signalled or adopted while
   * it still runs the task's command.
   */
  sweep(cwd: string, sessionId = "", adopt = true): Task[] {
    const adopted: Task[] = [];
    const referenced: StateEntry[] = [];
    const inside = (a: string, b: string) => a === b || a.startsWith(`${b}${path.sep}`);
    // A Git worktree sits inside its main checkout (`<project>/.worktrees/<branch>`), so folder
    // containment alone would hand one checkout's services to another's sessions. Adopt only within
    // the same checkout (or, outside Git, by containment alone), and nothing whose folder is gone.
    const home = checkoutRoot(cwd);
    const adoptable = (dir: string) =>
      (inside(dir, cwd) || inside(cwd, dir)) && fs.existsSync(dir) && checkoutRoot(dir) === home;
    const files: { file: string; owner: number; entries: StateEntry[] }[] = [];
    try {
      for (const name of fs.readdirSync(stateDir())) {
        const m = /^(\d+)\.json$/u.exec(name);
        if (m) files.push({ file: path.join(stateDir(), name), owner: Number(m[1]), entries: Registry.readEntries(path.join(stateDir(), name)) });
      }
    } catch {
      // No state yet.
    }
    // The single state.json of earlier versions.
    const legacy = path.join(bgDir(), "state.json");
    if (fs.existsSync(legacy)) {
      const byOwner = new Map<number, StateEntry[]>();
      for (const e of Registry.readEntries(legacy)) byOwner.set(e.owner ?? 0, [...(byOwner.get(e.owner ?? 0) ?? []), e]);
      for (const [owner, entries] of byOwner) files.push({ file: "", owner, entries });
      fs.rmSync(legacy, { force: true });
    }
    for (const { file, owner, entries } of files) {
      if (owner === process.pid) continue;
      const ownerAlive = owner > 0 && pidAlive(owner);
      const left: StateEntry[] = [];
      for (const e of entries) {
        if (this.tasks.has(e.id)) continue;
        // A live pi still owns it, unless it quit and released it.
        if (ownerAlive && !e.released) {
          left.push(e);
          continue;
        }
        if (!groupAlive(e.pid) || !stillOurs(e.pid, e.command)) continue;
        if (!e.keep) {
          signalGroup(e.pid, "SIGTERM");
          const pgid = e.pid;
          setTimeout(() => {
            if (groupAlive(pgid) && stillOurs(pgid, e.command)) signalGroup(pgid, "SIGKILL");
          }, KILL_GRACE_MS).unref?.();
          continue;
        }
        if (!adopt || !adoptable(e.cwd)) {
          left.push({ ...e, released: true });
          continue;
        }
        const task: Task = {
          id: this.tasks.has(e.id) ? this.newId() : e.id,
          name: e.name,
          kind: e.kind,
          command: e.command,
          cwd: e.cwd,
          logPath: e.logPath,
          sessionId,
          pid: e.pid,
          startedAt: e.startedAt,
          status: "running",
          ready: e.ready,
          readyPattern: e.readyPattern,
          ...(e.progressSpec ? { progressSpec: e.progressSpec } : {}),
          keep: true,
          origin: "user",
          delivered: true,
          readyDelivered: true,
          adopted: true,
        };
        this.tasks.set(task.id, task);
        if (task.readyPattern && !task.ready) {
          try {
            this.followers.set(task.id, { follower: new LogFollower(task.logPath), re: parsePattern(task.readyPattern) });
          } catch {
            // A pattern that no longer parses: it just stays "starting".
          }
        }
        adopted.push(task);
      }
      referenced.push(...left);
      const target = file || path.join(stateDir(), `${owner}.json`);
      if (owner > 0 && (file || left.length)) Registry.writeEntries(target, left);
    }
    this.persist();
    if (adopted.length) this.ensurePoller();
    this.cleanOldLogs(referenced);
    return adopted;
  }

  private cleanOldLogs(referenced: StateEntry[]): void {
    const cutoff = Date.now() - KEEP_LOG_DAYS * 86_400_000;
    const inUse = new Set([...referenced.map((e) => path.dirname(e.logPath)), ...[...this.tasks.values()].map((t) => path.dirname(t.logPath))]);
    let dirs: fs.Dirent[];
    try {
      dirs = fs.readdirSync(bgDir(), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirs) {
      if (!d.isDirectory() || d.name === "state") continue;
      const p = path.join(bgDir(), d.name);
      if (inUse.has(p)) continue;
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // Ignore.
      }
    }
  }
}

const KEY = Symbol.for("pi-bg.registry.v1");

/** The registry of this pi process, shared across `/reload` (see the top of this file). */
export function registry(): Registry {
  const g = globalThis as unknown as Record<symbol, unknown>;
  const current = g[KEY];
  if (current instanceof Registry) return current;
  const next = new Registry(undefined, () => new HostActivity());
  if (current) next.adopt(current);
  g[KEY] = next;
  return next;
}
