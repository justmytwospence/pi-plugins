import { describe, expect, it } from "vitest";
import { capacity, type MemoryBand } from "../src/headroom.ts";
import { bulkCharge, bulkLimit, choose, nominee, type ActivePermit, type Demand, type Evidence, type Ticket } from "../src/scheduling.ts";

const cap = capacity(18);
interface Job { id: string; at: number; runtime: number; demand: Demand }
interface Start { id: string; at: number }
interface Scenario {
  jobs: Job[];
  until: number;
  pressure: (at: number) => { busy: number; memory: MemoryBand };
}
const bounded = (id: string, at: number, runtime: number): Job => ({ id, at, runtime, demand: { load: "bounded", workers: 1 } });
const bulk = (id: string, at: number, runtime: number, workers: number): Job => ({ id, at, runtime, demand: { load: "bulk", workers } });

/** Each tick releases finished jobs, registers arrivals, samples, then grants at most one. */
function replay({ jobs, until, pressure }: Scenario): Start[] {
  const waiting: Ticket[] = [];
  const active: { permit: ActivePermit; ends: number }[] = [];
  const starts: Start[] = [];
  let lastBulkLaunch: number | undefined;
  let previous = pressure(0);
  for (let at = 0; at <= until; at += 2_000) {
    for (let i = active.length - 1; i >= 0; i--) if (active[i].ends <= at) active.splice(i, 1);
    for (const job of jobs.filter((job) => job.at === at)) {
      waiting.push({ id: job.id, demand: job.demand, joined: at, renewed: at });
    }
    const { busy, memory } = pressure(at);
    const evidence: Evidence = {
      sampledAt: at, capacity: cap, cpuState: "valid", memory,
      intervals: [{ busy: previous.busy, healthy: previous.memory === "healthy" }, { busy, healthy: memory === "healthy" }], lastBulkLaunch,
    };
    previous = { busy, memory };
    const permits = active.map(({ permit }) => permit);
    const decision = choose(waiting, permits, evidence, at);
    const id = nominee(waiting, permits, decision, at);
    if (id !== undefined) {
      const index = waiting.findIndex((ticket) => ticket.id === id);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(starts.some((start) => start.id === id)).toBe(false);
      const [ticket] = waiting.splice(index, 1);
      const job = jobs.find((candidate) => candidate.id === id)!;
      starts.push({ id, at });
      active.push({ permit: { name: id, ...ticket.demand }, ends: at + job.runtime });
      if (ticket.demand.load === "bulk") lastBulkLaunch = at;
    }
    expect(active.filter(({ permit }) => permit.load === "bounded").reduce((sum, { permit }) => sum + (permit.workers ?? 1), 0)).toBeLessThanOrEqual(cap.lane);
    expect(active.filter(({ permit }) => permit.load === "bulk").reduce((sum, { permit }) => sum + bulkCharge(permit.workers, cap), 0)).toBeLessThanOrEqual(bulkLimit(cap));
  }
  return starts;
}

const healthy = (busy: number) => () => ({ busy, memory: "healthy" as const });

describe("virtual scheduling replay", () => {
  it.each([
    { name: "overlapping bounded singles", jobs: [bounded("long", 0, 360_000), bounded("short", 16_000, 6_000)], until: 360_000, pressure: healthy(20), expected: [{ id: "long", at: 0 }, { id: "short", at: 16_000 }] },
    { name: "sleeping wide holders", jobs: [bulk("wide-1", 0, 120_000, 16), bulk("wide-2", 2_000, 120_000, 16), bulk("wide-3", 4_000, 120_000, 16)], until: 30_000, pressure: healthy(5), expected: [{ id: "wide-1", at: 0 }, { id: "wide-2", at: 4_000 }] },
  ])("preserves capacity and deterministic order: $name", ({ expected, ...scenario }) => {
    expect(replay(scenario)).toEqual(expected);
    expect(replay(scenario)).toEqual(expected);
  });

  it("backfills until the wide head ages out, drains, and starts it on recovery", () => {
    const jobs = [bulk("holder", 0, 120_000, 16), bulk("head", 2_000, 120_000, 16),
      ...Array.from({ length: 18 }, (_, i) => bulk(`narrow-${i}`, 4_000 + i * 4_000, 8_000, 1))];
    const starts = replay({ jobs, until: 72_000, pressure: (at) => ({ busy: at < 70_000 ? 85 : 5, memory: "healthy" }) });
    expect(starts[0]).toEqual({ id: "holder", at: 0 });
    expect(starts.filter(({ id }) => id.startsWith("narrow"))).toEqual(
      Array.from({ length: 15 }, (_, i) => ({ id: `narrow-${i}`, at: 4_000 + i * 4_000 })),
    );
    expect(starts.filter(({ at }) => at >= 62_000 && at < 72_000)).toEqual([]);
    expect(starts.at(-1)).toEqual({ id: "head", at: 72_000 });
  });

  it("does not turn sleeping permits into unsafe starts under CPU or memory pressure", () => {
    const jobs = [bulk("wide-1", 0, 120_000, 16), bulk("wide-2", 2_000, 120_000, 16),
      bulk("narrow-cpu", 8_000, 120_000, 1), bulk("narrow-memory", 12_000, 120_000, 1)];
    const starts = replay({ jobs, until: 20_000, pressure: (at) => ({
      busy: at < 8_000 || at >= 12_000 ? 5 : 100,
      memory: at < 12_000 ? "healthy" : at < 16_000 ? "middle" : "critical",
    }) });
    expect(starts).toEqual([{ id: "wide-1", at: 0 }, { id: "wide-2", at: 4_000 }]);
  });
});
