import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeLock, readPrivateJson, tryLock, type Lock, type OpenFile } from "./admission-files.ts";
import { busyPercent, memoryBand, readHost, type CpuTimes, type HostReading } from "./headroom.ts";
import { readQueue } from "./queue-state.ts";
import { REASONS } from "./scheduling.ts";
import { recordSample } from "./scheduling-history.ts";
import type { HostDecision } from "./host-view.ts";
import { readProcesses, sampleGroups, type ProcessSample } from "./host-sample.ts";
import { buildHostView, publishHostView, readHostView, validateHostView, type HostJob, type HostOwner, type HostView } from "./host-view.ts";

const LIMIT = 256 * 1024;
const ownerFile = /^owner-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i;
export interface MonitorOptions {
  dir: string; uid: number; lock?: Lock; now?: () => number; monotonic?: () => number;
  processes?: (signal: AbortSignal) => Promise<ProcessSample[]>;
  host?: (signal: AbortSignal, cpus?: ReturnType<typeof os.cpus>) => Promise<HostReading>;
  cpus?: typeof os.cpus; readView?: (now: number) => HostView | undefined;
  publish?: (view: HostView) => void; onView?: (view: HostView | undefined) => void;
}

/** Owner records contain only JobRef fields and state. Validate before using any field. */
function owner(value: unknown, now: number): (HostOwner & { partial?: boolean }) | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(k => !["version", "renewedAt", "partial", "jobs"].includes(k)) || v.version !== 1 || !Number.isSafeInteger(v.renewedAt) || (v.renewedAt as number) > now || now - (v.renewedAt as number) > 15_000 || (v.partial !== undefined && typeof v.partial !== "boolean") || !Array.isArray(v.jobs) || v.jobs.length > 256) return;
  const rows: Record<string, unknown>[] = [];
  for (const item of v.jobs) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const job = item as Record<string, unknown>;
    if (Object.keys(job).some(k => !["id", "ownerKey", "project", "label", "submittedAt", "startedAt", "pgid", "load", "workers", "fraction", "progressAt", "etaAt", "reason", "state"].includes(k))) return;
    if (job.pgid !== undefined && (!Number.isSafeInteger(job.pgid) || (job.pgid as number) <= 0)) return;
    const { pgid: _pgid, ...row } = job;
    rows.push(row);
  }
  if (!validateHostView({ version: 1, sampledAt: now, memory: "unknown", partial: false, jobs: rows })) return;
  return { jobs: v.jobs as HostJob[], partial: v.partial === true };
}

/** Observations are deliberately one-way. A missing batch cannot delay admission. */
function latestDecision(dir: string, uid: number, now: number): HostDecision | undefined {
  try {
    const { tickets, decision } = readQueue(dir, uid);
    if (!decision || decision.sampledAt > now || now - decision.sampledAt > 5_000) return;
    const ranks: NonNullable<HostDecision["ranks"]> = Object.fromEntries(tickets.map(({ id }, order) => {
      const rank = decision.ranks[id];
      return [id, { order, load: rank.load, ahead: rank.ahead, reason: rank.reason && REASONS[rank.reason] }];
    }));
    // The legacy-named budget is a sizing reference, not an aggregate reservation ceiling.
    return { budget: decision.capacity.bulk, laneWidth: decision.capacity.lane, ranks };
  } catch { return; }
}

export class HostMonitor {
  private readonly o: MonitorOptions;
  private file?: OpenFile;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private previous?: { at: number; cpu?: CpuTimes; processes: ProcessSample[] };
  private priorGroups?: Map<number, number | undefined>;
  private priorPi?: number;
  constructor(options: MonitorOptions) { this.o = options; }
  start(): void {
    if (this.controller) return;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const loop = async () => {
      try { await this.tick(signal); } catch { this.o.onView?.(undefined); }
      if (!signal.aborted) { this.timer = setTimeout(loop, 5_000 + (!this.file ? Math.random() * 500 : 0)); this.timer.unref?.(); }
    };
    this.timer = setTimeout(loop, Math.random() * 500);
    this.timer.unref?.();
  }
  async tick(signal: AbortSignal, onlyEmpty = false): Promise<void> {
    const now = (this.o.now ?? Date.now)();
    if (!this.file) {
      const view = (this.o.readView ?? readHostView)(now);
      if (view && view.sampledAt <= now + 2_000 && now - view.sampledAt <= 10_000) { this.o.onView?.(view); return; }
      const file = await tryLock(this.o.dir, "monitor.lock", this.o.uid, this.o.lock ?? nativeLock(), signal);
      if (signal.aborted) { file?.close(); signal.throwIfAborted(); }
      if (!file) { this.o.onView?.(view); return; }
      this.file = file;
    }
    signal.throwIfAborted();
    const owners: (HostOwner & { partial?: boolean })[] = [];
    for (const name of fs.readdirSync(this.o.dir)) {
      if (!ownerFile.test(name)) continue;
      try {
        const value = readPrivateJson(this.o.dir, name, this.o.uid, LIMIT);
        const parsed = owner(value, now);
        if (parsed) owners.push(parsed);
        else {
          // Only prune a validly timestamped stale file, re-reading under the monitor lock.
          const v = value as { renewedAt?: unknown } | undefined;
          if (v && Number.isSafeInteger(v.renewedAt) && now - (v.renewedAt as number) > 60_000) {
            const again = readPrivateJson(this.o.dir, name, this.o.uid, LIMIT) as { renewedAt?: unknown } | undefined;
            if (again?.renewedAt === v.renewedAt) fs.unlinkSync(path.join(this.o.dir, name));
          }
        }
      } catch { /* a broken owner must not suppress other owners */ }
    }
    const jobs = owners.flatMap(o => o.jobs);
    if (!jobs.length) {
      this.previous = undefined; this.priorGroups = undefined; this.priorPi = undefined;
      const view = buildHostView([], undefined, { memory: "unknown", partial: false }, now);
      (this.o.publish ?? publishHostView)(view); this.o.onView?.(view); return;
    }
    if (onlyEmpty) return;
    const at = (this.o.monotonic ?? (() => performance.now()))();
    let cpus: ReturnType<typeof os.cpus> = [];
    try { cpus = (this.o.cpus ?? os.cpus)(); } catch { /* unavailable */ }
    const [host, processes] = await Promise.all([(this.o.host ?? readHost)(signal, cpus), (this.o.processes ?? readProcesses)(signal)]);
    signal.throwIfAborted();
    const previous = this.previous;
    const elapsed = previous ? at - previous.at : 0;
    const valid = elapsed >= 1000 && elapsed <= 15_000;
    const groups = jobs.flatMap(j => j.pgid === undefined ? [] : [j.pgid]);
    const usage = sampleGroups(valid ? previous?.processes : undefined, processes, elapsed, groups);
    const pct = valid && previous?.cpu && host.cpu ? busyPercent(previous.cpu, host.cpu) : undefined;
    const smooth = (value: number, old: number | undefined) => old === undefined ? value : (value + old) / 2;
    const smoothed = new Map<number, number | undefined>();
    for (const [id, value] of usage.groups) smoothed.set(id, value === undefined ? undefined : smooth(value, this.priorGroups?.get(id)));
    const pi = usage.piCores === undefined ? undefined : smooth(usage.piCores, this.priorPi);
    let other: number | undefined;
    if (pct !== undefined && cpus.length && pi !== undefined && !usage.partial && [...smoothed.values()].every(x => x !== undefined)) {
      const remainder = pct / 100 * cpus.length - pi - [...smoothed.values()].reduce<number>((a, b) => a + (b ?? 0), 0);
      if (remainder >= -0.1) other = Math.max(0, remainder);
    }
    this.previous = { at, cpu: host.cpu, processes }; this.priorGroups = usage.groups; this.priorPi = usage.piCores;
    const band = memoryBand(host.memory);
    const decision = path.basename(this.o.dir) === "activity-v1" ? latestDecision(path.dirname(this.o.dir), this.o.uid, now) : undefined;
    const view = buildHostView(owners, decision, { memory: band === "healthy" ? "normal" : band === "middle" ? "warning" : band, partial: usage.partial || owners.some(owner => owner.partial), ...(cpus.length ? { cpuCount: cpus.length } : {}), ...(pct !== undefined ? { busyPercent: pct } : {}), ...(pi !== undefined ? { piCores: Math.round(pi * 10) / 10 } : {}), ...(other !== undefined ? { otherCores: Math.round(other * 10) / 10 } : {}), groups: smoothed }, now);
    (this.o.publish ?? publishHostView)(view); this.o.onView?.(view);
    try { recordSample(this.o.dir, this.o.uid, view); } catch { /* telemetry only */ }
  }
  stop(): void {
    this.controller?.abort(); this.controller = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined; this.file?.close(); this.file = undefined;
    this.previous = undefined; this.priorGroups = undefined; this.priorPi = undefined;
  }
}
