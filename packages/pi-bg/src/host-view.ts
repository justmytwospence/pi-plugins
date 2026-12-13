import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareDirectory, readPrivateJson, replacePrivateJson } from "./admission-files.ts";

export type Load = "unmanaged" | "legacy" | "bulk" | "bounded";
export interface HostActivityRow {
  id: string; ownerKey: string; project: string; label: string;
  state: "running" | "queued" | "finishing"; load: Load; submittedAt: number;
  startedAt?: number; workers?: number; cores?: number; fraction?: number; progressAt?: number; etaAt?: number; reason?: string; ahead?: number; earlier?: number;
}
export interface HostView {
  version: 1; sampledAt: number; cpuCount?: number; busyPercent?: number;
  memory: "normal" | "warning" | "critical" | "unknown"; piCores?: number; otherCores?: number;
  /** Legacy-named bulk sizing reference, not an aggregate reservation ceiling. */
  budget?: number; laneWidth?: number; partial: boolean; jobs: HostActivityRow[];
}
export type HostActivityV1 = HostView;
export interface HostOwner { jobs: readonly HostJob[] }
export interface HostJob {
  id: string; ownerKey: string; project: string; label: string; submittedAt: number; startedAt?: number; pgid?: number;
  load: Load; workers?: number; fraction?: number; progressAt?: number; etaAt?: number; reason?: string; state?: HostActivityRow["state"];
}
export interface HostDecision {
  /** Legacy-named bulk sizing reference, not an aggregate reservation ceiling. */
  budget?: number;
  laneWidth?: number;
  ranks?: Readonly<Record<string, { order: number; load: Load; ahead: number; reason?: string }>>;
}
export interface HostUsage {
  cpuCount?: number; busyPercent?: number; memory: HostView["memory"]; piCores?: number; otherCores?: number; partial: boolean;
  groups?: ReadonlyMap<number, number | undefined>;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exact = (v: Record<string, unknown>, required: string[], optional: string[]) => required.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => required.includes(k) || optional.includes(k));
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const text = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && [...v].length <= max && v === v.normalize("NFC") && /^[\p{L}\p{N} ._:+-]+$/u.test(v) && !/(?:https?:|www\.|[\w.+-]+@[\w.-]+|[A-Za-z0-9_-]{32,})/i.test(v);
const name = (v: unknown) => text(v, 48) && typeof v === "string" && v === v.normalize("NFKC") && !/\.\.|(?:https?|ftp):|\b(?:token|secret|password|apikey|api-key)\b/i.test(v) && !/\b[\p{L}\p{N}_+-]{24,}\b/u.test(v) && !/^(?:bash|sh|zsh|env|sudo|npm|npx|pnpm|yarn|node|python\d*|pip|uv|make|cargo|git|docker)\b/i.test(v) && !/(?:^|\s)--?[\p{L}\p{N}]/u.test(v);
const opt = (v: Record<string, unknown>, k: string, valid: (value: unknown) => boolean) => !Object.hasOwn(v, k) || valid(v[k]);

/** Strict shared wire schema: unknown properties and invalid optional values are rejected. */
export function validateHostView(value: unknown): value is HostView {
  if (!record(value) || !exact(value, ["version", "sampledAt", "memory", "partial", "jobs"], ["cpuCount", "busyPercent", "piCores", "otherCores", "budget", "laneWidth"]) || value.version !== 1 || !integer(value.sampledAt) || !["normal", "warning", "critical", "unknown"].includes(value.memory as string) || typeof value.partial !== "boolean" || !Array.isArray(value.jobs) || value.jobs.length > 256) return false;
  if (!["cpuCount", "budget", "laneWidth"].every(k => opt(value, k, n => integer(n) && n > 0)) || !["piCores", "otherCores"].every(k => opt(value, k, finite)) || !opt(value, "busyPercent", n => finite(n) && n <= 100)) return false;
  const ids = new Set<string>();
  for (const row of value.jobs) {
    if (!record(row) || !exact(row, ["id", "ownerKey", "project", "label", "state", "load", "submittedAt"], ["startedAt", "workers", "cores", "fraction", "progressAt", "etaAt", "reason", "ahead", "earlier"]) || typeof row.id !== "string" || !uuid.test(row.id) || ids.has(row.id.toLowerCase()) || typeof row.ownerKey !== "string" || !/^[0-9a-f]{64}$/.test(row.ownerKey) || !name(row.project) || !name(row.label) || !["running", "queued", "finishing"].includes(row.state as string) || !["unmanaged", "legacy", "bulk", "bounded"].includes(row.load as string) || !integer(row.submittedAt)) return false;
    ids.add(row.id.toLowerCase());
    if (!["startedAt", "progressAt", "etaAt", "ahead", "earlier"].every(k => opt(row, k, integer)) || !opt(row, "workers", n => integer(n) && n > 0) || !opt(row, "cores", finite) || !opt(row, "fraction", n => finite(n) && n <= 1) || !opt(row, "reason", n => text(n, 128))) return false;
  }
  return true;
}

export function buildHostView(owners: readonly HostOwner[], decision: HostDecision | undefined, usage: HostUsage, now: number): HostView {
  const jobs: HostActivityRow[] = [];
  for (const owner of owners) for (const job of owner.jobs) {
    const rank = job.state === "queued" ? decision?.ranks?.[job.id] : undefined;
    const state = job.state ?? (job.startedAt === undefined ? "queued" : "running");
    const row: HostActivityRow = { id: job.id, ownerKey: job.ownerKey, project: job.project, label: job.label, state, load: rank?.load ?? job.load, submittedAt: job.submittedAt };
    if (job.startedAt !== undefined) row.startedAt = job.startedAt;
    if (job.workers !== undefined) row.workers = job.workers;
    const cores = job.pgid === undefined ? undefined : usage.groups?.get(job.pgid);
    if (cores !== undefined) row.cores = Math.round(cores * 10) / 10;
    if (job.fraction !== undefined) row.fraction = job.fraction;
    if (job.progressAt !== undefined) row.progressAt = job.progressAt;
    if (job.etaAt !== undefined && job.progressAt !== undefined && job.progressAt <= now && now - job.progressAt <= 30_000 && job.etaAt > now) row.etaAt = job.etaAt;
    const reason = rank?.reason ?? job.reason;
    if (reason) row.reason = /^CPU \d+%$/.test(reason) ? "CPU busy" : reason;
    if (rank?.ahead !== undefined) row.ahead = rank.ahead;
    jobs.push(row);
  }
  const order = (row: HostActivityRow) => decision?.ranks?.[row.id]?.order ?? Number.MAX_SAFE_INTEGER;
  jobs.sort((a, b) => Number(a.state === "queued") - Number(b.state === "queued") ||
    (a.state === "queued" ? order(a) - order(b) || a.submittedAt - b.submittedAt
      : (a.startedAt ?? a.submittedAt) - (b.startedAt ?? b.submittedAt)) || a.id.localeCompare(b.id));
  let earlier = 0;
  let previousAt = -1;
  let peersAtTime = 0;
  for (const row of jobs) {
    if (row.state !== "queued" || row.load !== "legacy") continue;
    if (row.submittedAt !== previousAt) {
      earlier += peersAtTime;
      peersAtTime = 0;
      previousAt = row.submittedAt;
    }
    row.earlier = earlier;
    peersAtTime++;
  }
  const view: HostView = { version: 1, sampledAt: now, memory: usage.memory, partial: usage.partial || jobs.length > 256, jobs: jobs.slice(0, 256) };
  for (const key of ["cpuCount", "busyPercent", "piCores", "otherCores"] as const) if (usage[key] !== undefined) view[key] = usage[key];
  if (decision?.budget !== undefined) view.budget = decision.budget;
  if (decision?.laneWidth !== undefined) view.laneWidth = decision.laneWidth;
  if (!validateHostView(view)) throw new Error("Invalid host view");
  while (Buffer.byteLength(JSON.stringify(view)) > 256 * 1024 && view.jobs.length) {
    view.jobs.pop();
    view.partial = true;
  }
  return view;
}

function directory(create: boolean): { dir: string; uid: number } {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Host activity requires Unix ownership");
  let dir = path.join(os.homedir(), ".cache");
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  for (const part of ["pi-host-activity", "v1", createHash("sha256").update(os.hostname()).digest("hex").slice(0, 16)]) {
    dir = prepareDirectory(path.join(dir, part), uid, create);
  }
  return { dir, uid };
}
export function readHostView(now: number): HostView | undefined {
  try {
    const { dir, uid } = directory(false);
    const value = readPrivateJson(dir, "current.json", uid, 256 * 1024);
    return validateHostView(value) && integer(now) && value.sampledAt <= now + 2_000 && now - value.sampledAt <= 15_000 ? value : undefined;
  } catch { return undefined; }
}
export function publishHostView(view: HostView): void {
  if (!validateHostView(view)) throw new Error("Invalid host view");
  const { dir, uid } = directory(true);
  replacePrivateJson(dir, "current.json", uid, view, 256 * 1024);
}
