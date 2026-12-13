import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prepareDirectory, replacePrivateJson, type Lock } from "./admission-files.ts";
import { HostMonitor } from "./host-monitor.ts";
import { recordOutcome } from "./scheduling-history.ts";
import { eta } from "./progress.ts";
import { readHostView, type HostJob, type HostView } from "./host-view.ts";
import type { Task } from "./registry.ts";
import type { ProcessSample } from "./host-sample.ts";

/** Private coordination data. This is never sent directly to a display client. */
export interface JobRef {
  id: string;
  ownerKey: string;
  project: string;
  label: string;
  submittedAt: number;
  startedAt?: number;
  pgid?: number;
  load: "unmanaged" | "legacy" | "bulk" | "bounded";
  workers?: number;
  fraction?: number;
  progressAt?: number;
  etaAt?: number;
  reason?: string;
}

/** Equality marker only; it is not an authorization credential. */
export function ownerKey(sessionId: string): string {
  return createHash("sha256").update(`pi-activity-v1\0${sessionId}`).digest("hex");
}

// Explicit names are visible to the host owner. These checks limit accidental disclosure;
// they cannot detect every secret.
function safeName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.normalize("NFKC").trim();
  if ([...normalized].length > 48 || !/^[\p{L}\p{N} ._:+-]+$/u.test(normalized)) return undefined;
  if (/\.{2}|(?:https?|ftp):|\b(?:token|secret|password|apikey|api-key)\b/i.test(normalized)) return undefined;
  if (/\b[\p{L}\p{N}_+-]{24,}\b/u.test(normalized)) return undefined;
  // Reject common shell invocations and flags, rather than presenting a command as a label.
  if (/^(?:bash|sh|zsh|env|sudo|npm|npx|pnpm|yarn|node|python\d*|pip|uv|make|cargo|git|docker)\b/i.test(normalized) || /(?:^|\s)--?[\p{L}\p{N}]/u.test(normalized)) return undefined;
  return normalized || undefined;
}

export function safeLabel(explicitName: string | undefined, id: string): string {
  return safeName(explicitName) ?? `Job ${id.slice(0, 6)}`;
}

export function safeProject(cwd: string): string {
  let current = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) {
      const name = path.basename(current);
      const parent = path.dirname(current);
      const project = path.basename(parent) === ".worktrees"
        ? `${path.basename(path.dirname(parent))}:${name}` : name;
      return safeName(project) ?? "Local";
    }
    const parent = path.dirname(current);
    if (parent === current) return "Local";
    current = parent;
  }
}

export interface HostActivityOptions {
  /** An isolated activity directory; tests should always provide this. */
  dir?: string;
  now?: () => number;
  monotonic?: () => number;
  lock?: Lock;
  processes?: (signal: AbortSignal) => Promise<ProcessSample[]>;
  readView?: (now: number) => HostView | undefined;
  publish?: (view: HostView) => void;
}

/** Best-effort telemetry. No operation here can block task lifecycle or admission. */
export class HostActivity {
  private readonly options: HostActivityOptions;
  private readonly name = `owner-${randomUUID()}.json`;
  private readonly jobs = new Map<string, HostJob>();
  private readonly listeners = new Set<(view: HostView | undefined) => void>();
  private directory?: string;
  private monitor?: HostMonitor;
  private timer?: ReturnType<typeof setInterval>;
  private delayed?: ReturnType<typeof setTimeout>;
  private reader?: ReturnType<typeof setInterval>;
  private view?: HostView;
  constructor(options: HostActivityOptions = {}) { this.options = options; }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private uid(): number { const uid = process.getuid?.(); if (uid === undefined) throw new Error("Unix ownership unavailable"); return uid; }
  private dir(): string {
    if (this.directory) return this.directory;
    const uid = this.uid();
    const dir = this.options.dir ?? path.join(prepareDirectory(undefined, uid), "activity-v1");
    return this.directory = prepareDirectory(dir, uid);
  }
  private emit(view: HostView | undefined): void {
    if (this.view?.sampledAt === view?.sampledAt && this.view?.jobs.length === view?.jobs.length) return;
    this.view = view;
    for (const listener of this.listeners) { try { listener(view); } catch { /* observer isolation */ } }
  }
  private write(): void {
    if (!this.jobs.size) return;
    const jobs = [...this.jobs.values()];
    replacePrivateJson(this.dir(), this.name, this.uid(), { version: 1, renewedAt: this.now(), partial: jobs.length > 256, jobs: jobs.slice(0, 256) }, 256 * 1024);
  }
  private start(): void {
    if (this.timer) return;
    const dir = this.dir();
    this.monitor = new HostMonitor({ dir, uid: this.uid(), lock: this.options.lock, now: this.options.now, monotonic: this.options.monotonic, processes: this.options.processes, readView: this.options.readView ?? (this.options.dir ? () => this.view : undefined), publish: this.options.publish ?? (this.options.dir ? () => {} : undefined), onView: view => this.emit(view) });
    this.monitor.start();
    this.timer = setInterval(() => { try { this.write(); } catch { /* telemetry only */ } }, 5_000);
    this.timer.unref?.();
  }
  track(task: Task, explicitName?: string): void {
    try {
      if (!task.activityId || this.jobs.has(task.activityId)) return;
      this.jobs.set(task.activityId, { id: task.activityId, ownerKey: ownerKey(task.sessionId), project: safeProject(task.cwd), label: safeLabel(explicitName, task.activityId), submittedAt: task.requestedAt ?? task.startedAt ?? this.now(), load: task.demand?.load ?? (task.requestedAt !== undefined ? "legacy" : "unmanaged"), state: task.status === "queued" ? "queued" : "running" });
      this.update(task); this.write(); this.start();
    } catch { /* never interfere with launching */ }
  }
  private update(task: Task): boolean {
    const job = task.activityId && this.jobs.get(task.activityId);
    if (!job) return false;
    const before = JSON.stringify(job);
    job.state = task.status === "queued" ? "queued" : task.status === "running" ? "running" : "finishing";
    if (task.demand) {
      job.load = task.effectiveLoad ?? task.demand.load;
      if (task.demand.workers !== undefined) job.workers = task.demand.workers;
    }
    if (task.startedAt > 0) job.startedAt = task.startedAt;
    if (task.pid && task.pid > 0) job.pgid = task.pid;
    if (task.queueReason) {
      const reason = /^CPU \d+%$/.test(task.queueReason) ? "CPU busy" : task.queueReason.replace(/^(?:bounded|bulk): /u, "").replace(/ \[\d+ ahead\]$/u, "");
      job.reason = /^[\p{L}\p{N} ._:+-]{1,128}$/u.test(reason) ? reason.normalize("NFC") : "waiting for host capacity";
    } else delete job.reason;
    if (task.progress && Number.isFinite(task.progress.fraction) && task.progress.fraction >= 0 && task.progress.fraction <= 1) {
      job.fraction = task.progress.fraction; job.progressAt = task.progress.at;
      const remaining = eta(task.progress, this.now());
      if (remaining !== undefined && remaining > 0 && this.now() - task.progress.at <= 30_000) job.etaAt = Math.floor(this.now() + remaining);
      else delete job.etaAt;
    }
    return before !== JSON.stringify(job);
  }
  changed(task: Task): void {
    try {
      const job = task.activityId && this.jobs.get(task.activityId);
      if (!job) return;
      const state = `${job.state}|${job.pgid}|${job.reason}`;
      if (!this.update(task)) return;
      if (state !== `${job.state}|${job.pgid}|${job.reason}`) { this.write(); return; }
      if (!this.delayed) { this.delayed = setTimeout(() => { this.delayed = undefined; try { this.write(); } catch { /* telemetry only */ } }, 5_000); this.delayed.unref?.(); }
    } catch { /* telemetry only */ }
  }
  ended(task: Task): void {
    try {
      if (!task.activityId || !this.jobs.delete(task.activityId)) return;
      try { recordOutcome(this.dir(), this.uid(), task); } catch { /* telemetry only */ }
      if (this.jobs.size) { this.write(); return; }
      if (this.delayed) clearTimeout(this.delayed); this.delayed = undefined;
      if (this.timer) clearInterval(this.timer); this.timer = undefined;
      if (this.directory) { try { fs.unlinkSync(path.join(this.directory, this.name)); } catch { /* already gone */ } }
      const monitor = this.monitor; this.monitor = undefined;
      monitor?.stop();
      if (this.directory) {
        const final = new HostMonitor({ dir: this.directory, uid: this.uid(), lock: this.options.lock, now: this.options.now, monotonic: this.options.monotonic, processes: this.options.processes, readView: () => undefined, publish: this.options.publish ?? (this.options.dir ? () => {} : undefined), onView: view => { if (!this.jobs.size) this.emit(view); } });
        void final.tick(AbortSignal.timeout(4_000), true).catch(() => {}).finally(() => final.stop());
      }
    } catch { /* telemetry only */ }
  }
  subscribe(fn: (view: HostView | undefined) => void): () => void {
    this.listeners.add(fn);
    if (!this.reader) {
      const read = () => {
        // An active monitor already reads or produces this snapshot; idle observers never elect one.
        if (this.monitor) return;
        try { this.emit((this.options.readView ?? (this.options.dir ? () => undefined : readHostView))(this.now())); }
        catch { this.emit(undefined); }
      };
      read();
      this.reader = setInterval(read, 5_000);
      this.reader.unref?.();
    }
    return () => {
      this.listeners.delete(fn);
      if (!this.listeners.size && this.reader) { clearInterval(this.reader); this.reader = undefined; }
    };
  }
  current(): HostView | undefined {
    const now = this.now();
    if (this.view && this.view.sampledAt <= now + 2_000 && now - this.view.sampledAt <= 15_000) return this.view;
  }
  dispose(): void {
    try {
      if (this.delayed) clearTimeout(this.delayed); if (this.timer) clearInterval(this.timer);
      this.delayed = undefined; this.timer = undefined;
      if (this.reader) clearInterval(this.reader);
      this.reader = undefined;
      this.monitor?.stop(); this.monitor = undefined;
      if (this.directory) { try { fs.unlinkSync(path.join(this.directory, this.name)); } catch { /* absent */ } }
      this.jobs.clear(); this.listeners.clear(); this.view = undefined;
    } catch { /* telemetry only */ }
  }
}
