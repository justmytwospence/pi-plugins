import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prepareDirectory, readPrivateJson, replacePrivateJson } from "./admission-files.ts";
import { REASONS, type Reason } from "./scheduling.ts";
import type { HostView } from "./host-view.ts";
import type { Task } from "./registry.ts";

export type Outcome = { v: 1; requestedAt: number; startedAt: number; endedAt: number; load: "bounded" | "bulk"; workers?: number; status: "done" | "failed" | "killed" | "timeout" };
export type Sample = { v: 1; sampledAt: number; memory: HostView["memory"]; partial: boolean; queued: number; running: number; blocked: Partial<Record<Reason, number>>; busyPercent?: number; managed?: number; outside?: number; pi?: number };
export type History = { outcomes: Outcome[]; samples: Sample[]; skipped: number };
const LIMIT = 1024, WINDOW = 6 * 60 * 60 * 1000;
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, req: string[], opt: string[]) => req.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => req.includes(k) || opt.includes(k));
const optional = (v: Record<string, unknown>, k: string, fn: (x: unknown) => boolean) => !Object.hasOwn(v, k) || fn(v[k]);
const round = (n: number) => Math.round(n * 10) / 10;
const managedRow = (row: HostView["jobs"][number]) => row.load !== "unmanaged";

export function loadBreakdown(view: HostView): { managed?: number; outside?: number } {
  const rows = view.jobs.filter(row => managedRow(row) && row.state !== "queued");
  if (view.partial || rows.some(row => row.cores === undefined || !finite(row.cores))) return {};
  const sum = rows.reduce((n, row) => n + row.cores!, 0);
  const managed = round(sum);
  if (!finite(view.cpuCount) || !finite(view.busyPercent) || view.busyPercent > 100) return { managed };
  const remainder = view.cpuCount * view.busyPercent / 100 - sum;
  return remainder < -0.1 ? { managed } : { managed, outside: round(Math.max(0, remainder)) };
}
function validOutcome(v: unknown): v is Outcome {
  if (!object(v) || !exact(v, ["v", "requestedAt", "startedAt", "endedAt", "load", "status"], ["workers"]) || v.v !== 1 || !integer(v.requestedAt) || !integer(v.startedAt) || !integer(v.endedAt) || v.requestedAt > v.endedAt || (v.startedAt !== 0 && (v.startedAt < v.requestedAt || v.startedAt > v.endedAt)) || !["bounded", "bulk"].includes(v.load as string) || !["done", "failed", "killed", "timeout"].includes(v.status as string)) return false;
  return optional(v, "workers", n => integer(n) && n >= 1 && n <= 65535);
}
function validSample(v: unknown): v is Sample {
  if (!object(v) || !exact(v, ["v", "sampledAt", "memory", "partial", "queued", "running", "blocked"], ["busyPercent", "managed", "outside", "pi"]) || v.v !== 1 || !integer(v.sampledAt) || !["normal", "warning", "critical", "unknown"].includes(v.memory as string) || typeof v.partial !== "boolean" || !integer(v.queued) || !integer(v.running) || !object(v.blocked)) return false;
  if (!Object.entries(v.blocked).every(([k, n]) => Object.hasOwn(REASONS, k) && integer(n))) return false;
  return ["managed", "outside", "pi"].every(k => optional(v, k, finite)) && optional(v, "busyPercent", n => finite(n) && n <= 100);
}
const filename = (kind: string, slot: number) => `${kind}-${String(slot).padStart(4, "0")}.json`;
function directory(activityDir: string, uid: number, create: boolean): string {
  prepareDirectory(activityDir, uid, false);
  return prepareDirectory(path.join(activityDir, "history-v1"), uid, create);
}
export function recordOutcome(activityDir: string, uid: number, task: Task): void {
  try {
    if (task.kind !== "job" || !task.activityId || !task.demand) return;
    const value = { v: 1, requestedAt: task.requestedAt, startedAt: task.startedAt, endedAt: task.endedAt, load: task.effectiveLoad ?? task.demand.load, ...(task.demand.workers === undefined ? {} : { workers: task.demand.workers }), status: task.status };
    if (!validOutcome(value)) return;
    const slot = createHash("sha256").update(task.activityId).digest().readUInt32BE(0) % 8192;
    replacePrivateJson(directory(activityDir, uid, true), filename("job", slot), uid, value, LIMIT);
  } catch { /* history never affects lifecycle */ }
}
export function recordSample(activityDir: string, uid: number, view: HostView): void {
  try {
    const rows = view.jobs.filter(managedRow);
    const blocked: Partial<Record<Reason, number>> = {};
    for (const row of rows) if (row.state === "queued") for (const [code, text] of Object.entries(REASONS) as [Reason, string][]) {
      if (row.reason === text) blocked[code] = (blocked[code] ?? 0) + 1;
    }
    const value: Sample = { v: 1, sampledAt: view.sampledAt, memory: view.memory, partial: view.partial, queued: rows.filter(r => r.state === "queued").length, running: rows.filter(r => r.state !== "queued").length, blocked, ...(view.busyPercent === undefined ? {} : { busyPercent: view.busyPercent }), ...loadBreakdown(view), ...(view.piCores === undefined ? {} : { pi: view.piCores }) };
    if (!validSample(value)) return;
    replacePrivateJson(directory(activityDir, uid, true), filename("sample", Math.floor(view.sampledAt / 10_000) % 2160), uid, value, LIMIT);
  } catch { /* history never affects monitoring */ }
}
export function readHistory(activityDir: string, uid: number, now: number): History {
  const result: History = { outcomes: [], samples: [], skipped: 0 };
  let dir: string;
  try { dir = directory(activityDir, uid, false); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return result; throw error; }
  for (const name of fs.readdirSync(dir)) {
    const match = /^(job|sample)-(\d{4})\.json$/.exec(name);
    if (!match || Number(match[2]) >= (match[1] === "job" ? 8192 : 2160)) continue;
    try {
      const v = readPrivateJson(dir, name, uid, LIMIT);
      if (v === undefined) continue;
      if (match[1] === "job" && validOutcome(v)) { if (v.endedAt <= now && v.endedAt >= now - WINDOW) result.outcomes.push(v); }
      else if (match[1] === "sample" && validSample(v)) { if (v.sampledAt <= now && v.sampledAt >= now - WINDOW) result.samples.push(v); }
      else result.skipped++;
    } catch { result.skipped++; }
  }
  return result;
}
function stats(values: number[]) {
  values.sort((a, b) => a - b);
  const percentile = (p: number) => values.length ? values[Math.ceil(values.length * p) - 1]! : null;
  return { p50: percentile(.5), p95: percentile(.95), max: values.length ? values[values.length - 1]! : null };
}
export function summarize(history: History): object {
  const group = (outcomes: Outcome[]) => {
    const started = outcomes.filter(o => o.startedAt !== 0);
    return { count: outcomes.length, neverStarted: outcomes.length - started.length, status: Object.fromEntries((["done", "failed", "killed", "timeout"] as const).map(s => [s, outcomes.filter(o => o.status === s).length])), queueMs: stats(started.map(o => o.startedAt - o.requestedAt)), runtimeMs: stats(started.map(o => o.endedAt - o.startedAt)), submissionToEndMs: stats(started.map(o => o.endedAt - o.requestedAt)) };
  };
  const times = [...history.outcomes.map(o => o.requestedAt), ...history.samples.map(s => s.sampledAt)];
  const ends = [...history.outcomes.map(o => o.endedAt), ...history.samples.map(s => s.sampledAt)];
  const earliest = times.length ? Math.min(...times) : null, latest = ends.length ? Math.max(...ends) : null;
  const blocked: Partial<Record<Reason, number>> = {};
  for (const sample of history.samples) for (const [code, count] of Object.entries(sample.blocked) as [Reason, number][]) blocked[code] = (blocked[code] ?? 0) + count;
  return { bounded: group(history.outcomes.filter(o => o.load === "bounded")), bulk1To2: group(history.outcomes.filter(o => o.load === "bulk" && o.workers !== undefined && o.workers <= 2)), bulkOther: group(history.outcomes.filter(o => o.load === "bulk" && (o.workers === undefined || o.workers > 2))), samples: { count: history.samples.length, partial: history.samples.filter(s => s.partial).length, memory: Object.fromEntries((["normal", "warning", "critical", "unknown"] as const).map(m => [m, history.samples.filter(s => s.memory === m).length])), blocked, peakQueued: history.samples.length ? Math.max(...history.samples.map(s => s.queued)) : null, outsideCores: stats(history.samples.flatMap(s => s.outside === undefined ? [] : [s.outside])) }, skipped: history.skipped, earliest, latest, observedSuccessfulCompletionsPerHour: earliest !== null && latest !== null && latest - earliest >= 3_600_000 ? history.outcomes.filter(o => o.status === "done").length * 3_600_000 / (latest - earliest) : null };
}
