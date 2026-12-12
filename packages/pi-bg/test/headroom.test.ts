import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { busyPercent, capacity, cpuTimes, Headroom, hostCapacity, memoryBand, parseDarwinMemory, parseLinuxMemory, readHost, SAMPLE_MS, type HostReading, type MemoryReading } from "../src/headroom.ts";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  readFile: vi.fn(),
}));

const signal = new AbortController().signal;
const healthy: MemoryReading = { source: "darwin", level: 1 };
const middle: MemoryReading = { source: "darwin", level: 2 };
const critical: MemoryReading = { source: "darwin", level: 4 };

function fixture() {
  let now = 0, idle = 1_000, total = 2_000, reads = 0;
  let reading: HostReading = {};
  const policy = new Headroom({ now: () => now, read: () => { reads++; return reading; } });
  return {
    policy, reads: () => reads,
    sample(busy: number | undefined, memory: MemoryReading | null = healthy, elapsed = SAMPLE_MS) {
      now += elapsed;
      idle += 100 - (busy ?? 0);
      total += 100;
      reading = { cpu: busy === undefined ? undefined : { idle, total }, memory: memory ?? undefined };
      return policy.sample(signal);
    },
    resetCounters() { idle = 0; total = 100; },
  };
}

describe("heavy-job headroom", () => {
  it.each([[1, 1, 1], [2, 1, 1], [4, 3, 1], [8, 7, 1], [18, 16, 2], [64, 60, 4]])("sizes %i CPUs", (cpu, bulk, lane) => {
    expect(capacity(cpu)).toEqual({ cpu, bulk, lane });
  });

  it("falls back safely and rereads injected parallelism", () => {
    for (const value of [0, -1, 1.5, Infinity, NaN, undefined, Number.MAX_SAFE_INTEGER + 1]) {
      expect(hostCapacity(() => value!)).toEqual(capacity(1));
    }
    expect(hostCapacity(() => { throw new Error("unavailable"); })).toEqual(capacity(1));
    let cores = 18;
    const read = () => cores;
    expect(hostCapacity(read)).toEqual(capacity(18));
    cores = 4;
    expect(hostCapacity(read)).toEqual(capacity(4));
  });

  it("uses CPU deltas, not lifetime counters, and drops invalid intervals", () => {
    const prev = cpuTimes([{ times: { user: 80, nice: 10, sys: 7, idle: 900, irq: 3 } }])!;
    const next = cpuTimes([{ times: { user: 155, nice: 20, sys: 7, idle: 910, irq: 8 } }])!;
    expect(prev).toEqual({ idle: 900, total: 1000 });
    expect(busyPercent(prev, next)).toBe(90);
    expect(busyPercent(next, next)).toBeUndefined();
    expect(busyPercent(next, prev)).toBeUndefined();
    expect(busyPercent(prev, { total: 1100, idle: 899 })).toBeUndefined();
    expect(busyPercent(prev, { total: 1100, idle: 1001 })).toBeUndefined();
    expect(cpuTimes([])).toBeUndefined();
    expect(cpuTimes([{ times: { user: NaN, nice: 0, sys: 0, idle: 900, irq: 0 } }])).toBeUndefined();
  });

  it("retains only two intervals and drops continuity after a gap, reset, skipped sample, or missing CPU", async () => {
    const { policy, sample, reads, resetCounters } = fixture();
    expect(await sample(90)).toMatchObject({ cpuState: "cold", intervals: [] });
    expect(await sample(90, healthy, 100)).toBeUndefined();
    expect(reads()).toBe(1);
    expect(await sample(90, healthy, 1_900)).toMatchObject({ cpuState: "valid", intervals: [{ busy: 90, healthy: true }] });
    expect((await sample(100))?.intervals).toHaveLength(2);
    expect((await sample(20, middle, 4_000))?.intervals).toEqual([{ busy: 100, healthy: true }, { busy: 20, healthy: false }]);
    expect(await sample(20, healthy, 4_001)).toMatchObject({ cpuState: "cold", intervals: [] });
    resetCounters();
    expect(await sample(20)).toMatchObject({ cpuState: "unavailable", intervals: [] });
    expect((await sample(20))?.intervals).toHaveLength(1);
    expect(await sample(undefined)).toMatchObject({ cpuState: "unavailable", intervals: [] });
    expect(await sample(20)).toMatchObject({ cpuState: "cold", intervals: [] });
    expect(policy.reset().cpuState).toBe("skipped");
    expect(await sample(20)).toMatchObject({ cpuState: "cold", intervals: [] });
    expect(await sample(20, healthy, -2_000)).toMatchObject({ cpuState: "cold", intervals: [] });
  });

  it("maps Darwin warning, critical, and malformed inputs", () => {
    expect([healthy, middle, critical].map(memoryBand)).toEqual(["healthy", "middle", "critical"]);
    expect(parseDarwinMemory("4\n")).toEqual(critical);
    for (const text of ["", "0", "3", "1junk", "2 4"]) expect(parseDarwinMemory(text)).toBeUndefined();
  });

  it("detects Linux and keeps partial reads when one of PSI or meminfo is unavailable", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    const read = vi.mocked(readFile);
    try {
      read.mockRejectedValueOnce(new Error("PSI not available"))
        .mockResolvedValueOnce("MemTotal: 1000 kB\nMemAvailable: 49 kB\n");
      const result = await readHost(signal, []);
      expect(read.mock.calls.map(([file]) => file)).toEqual(["/proc/pressure/memory", "/proc/meminfo"]);
      expect(result.cpu).toBeUndefined();
      expect(result.memory).toEqual({ source: "linux", some: undefined, full: undefined, available: 4.9 });
      expect(memoryBand(result.memory)).toBe("critical");
    } finally {
      Object.defineProperty(process, "platform", platform);
      read.mockReset();
    }
  });

  it("uses Linux PSI avg10 and available RAM independently and applies strict thresholds", () => {
    const psi = (some: number, full: number) => `some avg10=${some} avg60=70.00 avg300=80.04 total=19\nfull avg10=${full} avg60=60 total=1\n`;
    const ram = (available: number) => `MemTotal:        1000 kB\nMemAvailable:     ${available} kB\nSwapTotal: 900 kB\nSwapFree: 0 kB\n`;
    const linux = parseLinuxMemory(psi(4.99, 0.99), ram(200));
    expect(linux).toEqual({ source: "linux", some: 4.99, full: 0.99, available: 20 });
    expect(memoryBand(linux)).toBe("healthy");
    for (const reading of [parseLinuxMemory(psi(5, 0), ram(200)), parseLinuxMemory(psi(0, 1), ram(200)), parseLinuxMemory(psi(0, 0), ram(50))]) {
      expect(memoryBand(reading)).toBe("middle");
    }
    for (const reading of [parseLinuxMemory(psi(0, 5)), parseLinuxMemory(undefined, ram(49))]) {
      expect(memoryBand(reading)).toBe("critical");
    }
    const malformed = parseLinuxMemory("some avg10=0junk\nfull avg10=0.1.2\n", ram(1001));
    expect(malformed).toEqual({ source: "linux", some: undefined, full: undefined, available: undefined });
    expect(memoryBand(malformed)).toBe("unknown");
    expect(memoryBand(parseLinuxMemory(undefined, ram(999)))).toBe("unknown");
  });
});
