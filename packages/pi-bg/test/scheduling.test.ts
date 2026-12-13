import { describe, expect, it } from "vitest";
import { capacity } from "../src/headroom.ts";
import { bulkCharge, bulkLimit, canFit, choose, formatReason, nominee, normalizeDemand, type ActivePermit, type Demand, type Evidence, type Ticket } from "../src/scheduling.ts";

const now = 100_000;
const bulk = (workers?: number): Demand => workers === undefined ? { load: "bulk" } : { load: "bulk", workers };
const bounded = (workers = 1): Demand => ({ load: "bounded", workers });
const ticket = (id: string, demand: Demand, joined = now): Ticket => ({ id, demand, joined, renewed: now });
const active = (name: string, demand: Demand): ActivePermit => ({ name, ...demand });
const healthy = (busy: number, cpu = 18, lastBulkLaunch = now - 4_000): Evidence => ({
  sampledAt: now, capacity: capacity(cpu), memory: "healthy", cpuState: "valid",
  intervals: Array.from({ length: 2 }, () => ({ busy, healthy: true })), lastBulkLaunch,
});
const missing: Evidence = { ...healthy(0), cpuState: "unavailable", intervals: [], memory: "unknown" };

describe("worker capacity and measured headroom", () => {
  it.each([[1, 1], [2, 1], [8, 5], [18, 12], [64, 44]])("budgets %i CPUs", (cpu, limit) => {
    expect(bulkLimit(capacity(cpu))).toBe(limit);
    expect(bulkCharge(undefined, capacity(cpu))).toBe(Math.min(Math.ceil(cpu / 4), limit));
    expect(bulkCharge(1, capacity(cpu))).toBe(1);
  });

  it("caps wide and unknown charges while keeping v2 demand normalization", () => {
    const cap = capacity(18);
    expect(bulkCharge(65_535, cap)).toBe(5);
    expect(normalizeDemand(bulk(), cap)).toEqual({ load: "bulk", cost: 16 });
    expect(normalizeDemand(bounded(9), cap)).toEqual({ load: "bulk", workers: 9, cost: 9 });
    const wide = ticket("wide", bulk(8)), live = [active("first", bulk(16))];
    expect(choose([wide], live, healthy(72), now).winner).toBe(wide.id);
    expect(choose([wide], live, healthy(73), now).ranks.wide.reason).toBe("cpu-busy");
    expect(choose([wide], [...live, active("slot-1.lock", bulk())], healthy(5), now).ranks.wide.reason).toBe("bulk-budget");
    const narrow = ticket("narrow", bulk(1));
    expect(choose([narrow], live, healthy(94), now).winner).toBe(narrow.id);
    expect(choose([narrow], live, healthy(95), now).ranks.narrow.reason).toBe("cpu-busy");
    expect(choose([wide], live, { ...healthy(0), intervals: [{ busy: 0, healthy: true }, { busy: 80, healthy: true }] }, now).ranks.wide.reason).toBe("cpu-busy");
  });

  it("shares two bounded units but protects only the first single-worker start at saturation", () => {
    const small = ticket("small", bounded()), pair = ticket("pair", bounded(2));
    const one = active("one", bounded()), two = active("two", bounded());
    expect(choose([small], [one], healthy(20), now).winner).toBe(small.id);
    expect(choose([small], [one, two], healthy(20), now).ranks.small.reason).toBe("lane-in-use");
    expect(choose([small], [active("pair", bounded(2))], healthy(20), now).ranks.small.reason).toBe("lane-in-use");
    expect(choose([pair], [], healthy(20), now).winner).toBe(pair.id);
    expect(choose([small], [active("bulk", bulk(2))], healthy(100), now).winner).toBe(small.id);
    expect(choose([small], [one], healthy(100), now).ranks.small.reason).toBe("cpu-busy");
    expect(choose([pair], [], healthy(100), now).ranks.pair.reason).toBe("cpu-busy");
    expect(choose([small], [active("pair", bounded(2))], healthy(0, 8), now).ranks.small.reason).toBe("lane-in-use");
    expect(choose([small], [active("bulk", bulk(2))], healthy(0, 1), now).ranks.small.reason).toBe("lane-in-use");
    expect(choose([ticket("bulk", bulk())], [one], healthy(0, 1), now).ranks.bulk.reason).toBe("bulk-budget");
  });

  it("fails conservatively on pressure and staggered expansion", () => {
    const job = ticket("job", bulk(1)), live = [active("bulk", bulk(1))];
    expect(choose([job], [], missing, now).winner).toBe(job.id);
    expect(choose([job], live, missing, now).ranks.job.reason).toBe("readings-unavailable");
    expect(choose([ticket("small", bounded())], [], { ...missing, capacity: capacity(1) }, now).ranks.small.reason).toBe("readings-unavailable");
    for (const memory of ["critical", "middle"] as const) {
      expect(choose([job], [], { ...healthy(0), memory }, now).ranks.job.reason).toBe("memory");
      expect(choose([job], live, { ...healthy(0), memory }, now).ranks.job.reason).toBe("memory");
    }
    expect(choose([job], live, healthy(0, 18, now - 3_999), now).ranks.job.reason).toBe("bulk-cooldown");
    expect(choose([job], live, healthy(0), now).winner).toBe(job.id);
    expect(choose([job], live, healthy(100), now).ranks.job.reason).toBe("cpu-busy");
    expect(choose([job], live, healthy(0), now + 2_000).ranks.job.reason).toBe("sampling");
    expect(choose([job], live, healthy(0), now - 1).ranks.job.reason).toBe("sampling");
    expect(choose([job], live, { ...healthy(0), intervals: [{ busy: 0, healthy: true }] }, now).ranks.job.reason).toBe("sampling");
    expect(choose([job], [active("lane", bounded())], healthy(60, 2), now).winner).toBe(job.id);
  });
});

describe("bounded bulk backfill", () => {
  const held = [active("slot-1.lock", bulk()), active("slot-2.lock", bulk())];
  const wide = ticket("wide", bulk()), one = ticket("one", bulk(1)), two = ticket("two", bulk(2));
  const pick = (tickets: Ticket[], live = held, evidence = healthy(85), at = now) => nominee(tickets, live, choose(tickets, live, evidence, at), at);

  it("finds the oldest fitting narrow follower without changing the shared rank", () => {
    const jobs = [wide, ticket("other-wide", bulk()), two, one];
    const decision = choose(jobs, held, healthy(85), now);
    expect(decision.winner).toBeUndefined();
    expect(decision.ranks.wide.reason).toBe("bulk-budget");
    expect(formatReason(one, decision)).toBe("bulk: Earlier job in lane [3 ahead]");
    expect(canFit(jobs, held, capacity(18))).toBe(true);
    expect(canFit([wide], held, capacity(18))).toBe(false);
    expect(nominee(jobs, held, decision, now)).toBe(two.id);
    expect(pick(jobs, held, healthy(92))).toBe(one.id);
    expect(pick(jobs, held.slice(0, 1))).toBe(two.id);
    expect(pick(jobs, held.slice(0, 1), healthy(10))).toBe(wide.id);
    expect(pick([...jobs, ticket("small", bounded())])).toBe("small");
  });

  it("drains after 60 seconds and never overrides pressure checks", () => {
    const jobs = [{ ...wide, joined: now - 60_000 }, one];
    expect(pick(jobs)).toBeUndefined();
    jobs[0].joined++;
    expect(pick(jobs)).toBe(one.id);
    expect(pick(jobs, held, missing)).toBeUndefined();
    expect(pick(jobs, held, { ...healthy(0), memory: "middle" })).toBeUndefined();
    expect(pick(jobs, held, healthy(85, 18, now - 3_999))).toBeUndefined();
    expect(pick(jobs, held, healthy(85), now + 2_000)).toBeUndefined();
  });
});
