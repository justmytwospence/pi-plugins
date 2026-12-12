import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";

export const SAMPLE_MS = 2_000;
export const COOLDOWN_MS = 10_000;

export interface Capacity { cpu: number; bulk: number; lane: number }

export function capacity(parallelism: number): Capacity {
  const cpu = Number.isSafeInteger(parallelism) && parallelism > 0 ? parallelism : 1;
  const lane = Math.max(1, Math.floor(Math.sqrt(cpu) / 2));
  return { cpu, lane, bulk: Math.max(1, cpu - lane) };
}

export function hostCapacity(parallelism = () => os.availableParallelism()): Capacity {
  try { return capacity(parallelism()); }
  catch { return capacity(1); }
}

export type MemoryBand = "critical" | "middle" | "healthy" | "unknown";
export interface CpuInterval { busy: number; healthy: boolean }
export interface Pressure {
  cpuState: "cold" | "valid" | "unavailable" | "skipped";
  memory: MemoryBand;
  intervals: CpuInterval[];
}

export interface CpuTimes { idle: number; total: number }
export type MemoryReading =
  | { source: "darwin"; level: number }
  | { source: "linux"; some?: number; full?: number; available?: number };
export interface HostReading { cpu?: CpuTimes; memory?: MemoryReading }
export interface HeadroomOptions {
  now?: () => number;
  read?: (signal: AbortSignal) => HostReading | Promise<HostReading>;
}

export function cpuTimes(cpus: Pick<os.CpuInfo, "times">[]): CpuTimes | undefined {
  let idle = 0, total = 0;
  for (const { times } of cpus) {
    const counters = [times.user, times.nice, times.sys, times.idle, times.irq];
    if (counters.some((time) => !Number.isFinite(time) || time < 0)) return undefined;
    idle += times.idle;
    total += counters.reduce((sum, time) => sum + time, 0);
  }
  return total > 0 ? { idle, total } : undefined;
}

function validCpu(times: CpuTimes | undefined): times is CpuTimes {
  return !!times && Number.isFinite(times.total) && Number.isFinite(times.idle)
    && times.total > 0 && times.idle >= 0 && times.idle <= times.total;
}

export function busyPercent(prev: CpuTimes, next: CpuTimes): number | undefined {
  if (!validCpu(prev) || !validCpu(next)) return undefined;
  const total = next.total - prev.total, idle = next.idle - prev.idle;
  if (total <= 0 || idle < 0 || idle > total) return undefined;
  return (total - idle) / total * 100;
}

const validPercent = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0 && value <= 100;

export function parseDarwinMemory(text: string): MemoryReading | undefined {
  const level = text.trim();
  if (level === "1" || level === "2" || level === "4") return { source: "darwin", level: +level };
}

export function parseLinuxMemory(psi = "", meminfo = ""): MemoryReading {
  const avg10 = (kind: "some" | "full") => {
    const value = Number(new RegExp(`^${kind} +avg10=(\\d+(?:\\.\\d+)?)(?=\\s|$)`, "m").exec(psi)?.[1]);
    return validPercent(value) ? value : undefined;
  };
  const total = Number(/^MemTotal:[ \t]+(\d+)[ \t]+kB[ \t]*$/m.exec(meminfo)?.[1]);
  const available = Number(/^MemAvailable:[ \t]+(\d+)[ \t]+kB[ \t]*$/m.exec(meminfo)?.[1]);
  return {
    source: "linux", some: avg10("some"), full: avg10("full"),
    available: Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(available) && available <= total
      ? available / total * 100 : undefined,
  };
}

export function memoryBand(memory: MemoryReading | undefined): MemoryBand {
  if (!memory) return "unknown";
  if (memory.source === "darwin") {
    switch (memory.level) {
      case 4: return "critical";
      case 2: return "middle";
      case 1: return "healthy";
      default: return "unknown";
    }
  }
  const { some, full, available } = memory;
  if ((validPercent(full) && full >= 5) || (validPercent(available) && available < 5)) return "critical";
  if (!validPercent(some) || !validPercent(full) || !validPercent(available)) return "unknown";
  return some < 5 && full < 1 && available >= 20 ? "healthy" : "middle";
}

async function readHostMemory(signal: AbortSignal): Promise<MemoryReading | undefined> {
  let memory: MemoryReading | undefined;
  if (process.platform === "darwin") {
    memory = await new Promise((resolve) => {
      execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], {
        signal, timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 1024,
      }, (error, stdout) => resolve(error ? undefined : parseDarwinMemory(stdout)));
    });
  } else if (process.platform === "linux") {
    const read = (path: string) => readFile(path, { encoding: "utf8", signal }).catch(() => undefined);
    const [psi, meminfo] = await Promise.all([read("/proc/pressure/memory"), read("/proc/meminfo")]);
    memory = parseLinuxMemory(psi, meminfo);
  }
  signal.throwIfAborted();
  return memory;
}

export async function readHost(signal: AbortSignal, cpus?: Pick<os.CpuInfo, "times">[]): Promise<HostReading> {
  let cpu: CpuTimes | undefined;
  try { cpu = cpuTimes(cpus ?? os.cpus()); } catch { /* unavailable */ }
  return { cpu, memory: await readHostMemory(signal) };
}

/** Only the current queue head accumulates evidence, on demand. */
export class Headroom {
  readonly #now: NonNullable<HeadroomOptions["now"]>;
  readonly #read: NonNullable<HeadroomOptions["read"]>;
  readonly #readMemory: typeof readHostMemory;
  #previous?: { at: number; cpu?: CpuTimes };
  #pressure: Pressure = { cpuState: "skipped", memory: "unknown", intervals: [] };

  constructor({ now = () => performance.now(), read }: HeadroomOptions = {}) {
    this.#now = now;
    this.#read = read ?? readHost;
    this.#readMemory = read ? async (signal) => (await read(signal)).memory : readHostMemory;
  }

  reset(): Pressure {
    this.#previous = undefined;
    return this.#pressure = { cpuState: "skipped", memory: "unknown", intervals: [] };
  }

  async readMemory(signal: AbortSignal): Promise<MemoryBand> {
    signal.throwIfAborted();
    const memory = await this.#readMemory(signal);
    signal.throwIfAborted();
    return memoryBand(memory);
  }

  async sample(signal: AbortSignal): Promise<Pressure | undefined> {
    signal.throwIfAborted();
    const at = this.#now();
    const previous = this.#previous;
    if (previous && at >= previous.at && at - previous.at < SAMPLE_MS) return;
    const reading = await this.#read(signal);
    signal.throwIfAborted();

    const continuous = previous && at >= previous.at && at - previous.at <= 2 * SAMPLE_MS;
    const times = validCpu(reading.cpu) ? reading.cpu : undefined;
    const busy = continuous && previous.cpu && times ? busyPercent(previous.cpu, times) : undefined;
    const memory = memoryBand(reading.memory);
    this.#previous = { at, cpu: times };
    if (busy === undefined) {
      const cpuState = times && (!continuous || !previous.cpu) ? "cold" : "unavailable";
      return this.#pressure = { cpuState, memory, intervals: [] };
    }
    const latest = { busy, healthy: memory === "healthy" };
    return this.#pressure = { cpuState: "valid", memory, intervals: [...this.#pressure.intervals.slice(-1), latest] };
  }
}
