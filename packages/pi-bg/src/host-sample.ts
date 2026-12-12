import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export interface ProcessSample { pid: number; pgid: number; start: string; cpuMs: number; comm: string }
export interface GroupUsage { groups: Map<number, number | undefined>; piCores?: number; partial: boolean }

export function parseProcessTime(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d{2}(?:\.\d+)?)$/.exec(text);
  if (!match) return;
  const days = Number(match[1] ?? 0), hours = Number(match[2] ?? 0), minutes = Number(match[3]), seconds = Number(match[4]);
  if (seconds >= 60 || (match[2] !== undefined && minutes >= 60) || (match[1] !== undefined && hours >= 24)) return;
  const ms = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  return Number.isFinite(ms) ? ms : undefined;
}

export function parseLinuxStat(text: string, ticks: number): ProcessSample | undefined {
  if (!Number.isFinite(ticks) || ticks <= 0) return;
  const open = text.indexOf("("), close = text.lastIndexOf(")");
  if (open < 1 || close <= open) return;
  const pid = Number(text.slice(0, open).trim()), fields = text.slice(close + 1).trim().split(/\s+/);
  const pgid = Number(fields[2]), user = Number(fields[11]), system = Number(fields[12]), start = fields[19];
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(pgid) || pgid <= 0 || !/^\d+$/.test(start ?? "") || !Number.isSafeInteger(user) || user < 0 || !Number.isSafeInteger(system) || system < 0) return;
  return { pid, pgid, start: start!, cpuMs: (user + system) * 1000 / ticks, comm: text.slice(open + 1, close) };
}

export function parseDarwinProcesses(text: string): ProcessSample[] {
  const result: ProcessSample[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const cpuMs = parseProcessTime(m[4]!);
    const pid = Number(m[1]), pgid = Number(m[2]);
    if (cpuMs !== undefined && pid > 0 && pgid > 0) result.push({ pid, pgid, start: m[3]!, cpuMs, comm: m[5]! });
  }
  return result;
}

let clockTicks: Promise<number> | undefined;
export async function readProcesses(signal: AbortSignal): Promise<ProcessSample[]> {
  signal.throwIfAborted();
  if (process.platform === "darwin") {
    const { stdout } = await exec("/bin/ps", ["-A", "-o", "pid=,pgid=,lstart=,time=,comm="], { env: { LC_ALL: "C" }, signal, timeout: 3000, maxBuffer: 8 * 1024 * 1024 });
    return parseDarwinProcesses(stdout);
  }
  if (process.platform !== "linux") throw new Error("Unsupported process sampler platform");
  clockTicks ??= exec("/usr/bin/getconf", ["CLK_TCK"], { timeout: 3000, maxBuffer: 1024 }).then(({ stdout }) => {
    const n = Number(stdout.trim()); if (!Number.isSafeInteger(n) || n <= 0) throw new Error("Invalid CLK_TCK"); return n;
  });
  const ticks = await clockTicks;
  signal.throwIfAborted();
  const entries = await readdir("/proc");
  const samples = await Promise.all(entries.filter(name => /^\d+$/.test(name)).map(async name => {
    try { return parseLinuxStat(await readFile(`/proc/${name}/stat`, "utf8"), ticks); }
    catch (error) { if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined; throw error; }
  }));
  signal.throwIfAborted();
  return samples.filter((sample): sample is ProcessSample => sample !== undefined);
}

/** CPU core-equivalents for unchanged process identities. Missing identities are not zero. */
export function sampleGroups(previous: ProcessSample[] | undefined, current: ProcessSample[], elapsedMs: number, groups: readonly number[]): GroupUsage {
  const result: GroupUsage = { groups: new Map(), partial: false };
  const requested = new Set(groups);
  if (requested.size !== groups.length) result.partial = true;
  for (const group of requested) result.groups.set(group, undefined);
  if (!previous || !Number.isFinite(elapsedMs) || elapsedMs < 1000) { result.partial = true; return result; }
  const before = new Map(previous.map(p => [p.pid, p]));
  const after = new Map(current.map(p => [p.pid, p]));
  const sums = new Map<number, number>();
  const ambiguous = new Set<number>();
  for (const group of requested) {
    const oldLeader = before.get(group), newLeader = after.get(group);
    if (groups.filter(g => g === group).length > 1 || (oldLeader && newLeader && oldLeader.start !== newLeader.start)) {
      ambiguous.add(group);
      result.partial = true;
    }
  }
  let pi = 0, piKnown = false;
  for (const p of current) {
    const old = before.get(p.pid);
    const same = old && old.start === p.start && old.pgid === p.pgid && Number.isFinite(p.cpuMs) && Number.isFinite(old.cpuMs) && p.cpuMs >= old.cpuMs;
    if (requested.has(p.pgid)) {
      if (!same) { result.partial = true; continue; }
      sums.set(p.pgid, (sums.get(p.pgid) ?? 0) + (p.cpuMs - old.cpuMs) / elapsedMs);
    } else if (path.basename(p.comm) === "pi") {
      if (!same) { result.partial = true; continue; }
      piKnown = true; pi += (p.cpuMs - old.cpuMs) / elapsedMs;
    }
  }
  for (const p of previous) {
    const next = after.get(p.pid);
    if ((!next || next.start !== p.start || next.pgid !== p.pgid) && (requested.has(p.pgid) || path.basename(p.comm) === "pi")) result.partial = true;
  }
  // Stable descendants give a lower bound even when short-lived siblings are missed.
  for (const [group, value] of sums) if (!ambiguous.has(group)) result.groups.set(group, value);
  if (piKnown) result.piCores = pi;
  return result;
}
