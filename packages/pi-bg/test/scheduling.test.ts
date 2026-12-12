import { describe, expect, it } from "vitest";
import { capacity } from "../src/headroom.ts";
import { canFit, choose, formatReason, normalizeDemand, type ActivePermit, type Demand, type Evidence, type Ticket } from "../src/scheduling.ts";

const now = 100_000;
const bulk = (workers?: number): Demand => workers === undefined ? { load: "bulk" } : { load: "bulk", workers };
const bounded = (workers = 1): Demand => ({ load: "bounded", workers });
const ticket = (id: string, demand: Demand): Ticket => ({ id, demand, joined: 0, renewed: now });
const active = (name: string, demand: Demand): ActivePermit => ({ name, ...demand });
const healthy = (busy: number, cap = 18): Evidence => ({
  sampledAt: now, capacity: capacity(cap), memory: "healthy", cpuState: "valid",
  intervals: Array.from({ length: 2 }, () => ({ busy, healthy: true })), lastBulkLaunch: now - 10_000,
});

describe("adaptive budget and serial lane", () => {
  it("replays two capped bulk jobs, saturation, and exactly one bounded admission at a time", () => {
    const one = ticket("bulk1", bulk(8)), two = ticket("bulk2", bulk(8)), three = ticket("bulk3", bulk(1));
    const smallA = ticket("small1", bounded()), smallB = ticket("small2", bounded());
    const liveOne = active(one.id, one.demand), liveTwo = active(two.id, two.demand), liveSmall = active(smallA.id, smallA.demand);
    expect(choose([one, two, three], [], healthy(0), now).winner).toBe(one.id);
    expect(choose([two, three], [liveOne], healthy(45), now).winner).toBe(two.id);
    expect(choose([two, three], [liveOne], healthy(57), now).winner).toBeUndefined();
    const capped = choose([three, smallA, smallB], [liveOne, liveTwo], healthy(100), now);
    expect(capped.winner).toBe(smallA.id);
    expect(capped.ranks).toEqual({ bulk3: { load: "bulk", ahead: 0, reason: "bulk-budget" }, small1: { load: "bounded", ahead: 0 }, small2: { load: "bounded", ahead: 1, reason: "earlier-in-lane" } });
    const waiting = choose([three, smallB], [liveOne, liveTwo, liveSmall], healthy(100), now);
    expect(waiting.winner).toBeUndefined();
    expect(formatReason(smallB, waiting)).toBe("bounded: Small-job lane in use");
    expect(choose([three, smallB], [liveOne, liveTwo], healthy(100), now).winner).toBe(smallB.id);
    expect(choose([three], [liveOne], healthy(35), now).winner).toBe(three.id);
  });

  it("never backfills past an oversized/unknown bulk head; tracks only predecessors in the effective lane", () => {
    const tickets = [ticket("A", bulk()), ticket("B", bounded(9)), ticket("C", bounded()), ticket("D", bounded()), ticket("E", bounded()), ticket("F", bulk(1))];
    const live = [active("running", bulk(1)), active("lane", bounded())];
    const decision = choose(tickets, live, healthy(5), now);
    expect(decision.winner).toBeUndefined();
    expect(canFit(tickets, live, capacity(18))).toBe(false);
    expect(formatReason(tickets[2], decision)).toBe("bounded: Small-job lane in use");
    expect(formatReason(tickets[4], decision)).toBe("bounded: Small-job lane in use [2 ahead]");
    expect(formatReason(tickets[5], decision)).toBe("bulk: Earlier job in lane [2 ahead]");
    expect(normalizeDemand(bulk(), capacity(18))).toEqual({ load: "bulk", cost: 16 });
    expect(normalizeDemand(bulk(65535), capacity(18))).toEqual({ load: "bulk", workers: 65535, cost: 16 });
    expect(normalizeDemand(bounded(3), capacity(18))).toEqual({ load: "bulk", workers: 3, cost: 3 });
    expect(normalizeDemand({ load: "bounded" }, capacity(18))).toEqual({ load: "bounded", cost: 1 });
    expect(choose([tickets[5]], [active("unknown", bulk())], healthy(0), now).winner).toBeUndefined();
  });

  it("chooses the earliest registered eligible head, and shares a single permit on one CPU", () => {
    const a = { ...ticket("small", bounded()), joined: 22 }, b = ticket("bulk", bulk(1));
    expect(choose([a, b], [], healthy(0, 1), now).winner).toBe(a.id);
    expect(choose([b, a], [], healthy(0, 2), now).winner).toBe(b.id);
    expect(choose([a, b], [], healthy(100, 1), now).winner).toBeUndefined();
    expect(choose([a], [active("bulk", bulk(1))], healthy(0, 1), now).winner).toBeUndefined();
    expect(choose([b], [active("lane", bounded())], healthy(0, 1), now).winner).toBeUndefined();
    expect(choose([b], [active("lane", bounded())], healthy(60, 2), now).winner).toBe(b.id);
  });

  it("does not let cooldown, age, or missing readings override the gates", () => {
    const job = ticket("job", bulk(8)), small = ticket("small", bounded());
    const live = [active("bulk", bulk(5))];
    const missing: Evidence = { ...healthy(0), cpuState: "unavailable", intervals: [], memory: "unknown" };
    expect(choose([job], [], missing, now).winner).toBe(job.id);
    expect(choose([small], [], missing, now).winner).toBeUndefined();
    expect(choose([job, small], live, missing, now).winner).toBeUndefined();
    expect(choose([job, small], [], { ...missing, memory: "critical" }, now).ranks.job.reason).toBe("memory");
    expect(choose([job, small], live, { ...healthy(0), memory: "middle" }, now).winner).toBeUndefined();
    expect(choose([small, job], [], { ...healthy(0), memory: "middle" }, now).winner).toBe(job.id);
    expect(choose([job], live, { ...healthy(0), lastBulkLaunch: now - 9_999 }, now).ranks.job.reason).toBe("bulk-cooldown");
    expect(choose([small], live, { ...healthy(100), lastBulkLaunch: now }, now).winner).toBe(small.id);
    expect(choose([job], live, { ...healthy(0), intervals: [{ busy: 5, healthy: true }] }, now).ranks.job.reason).toBe("sampling");
    expect(choose([small], live, { ...healthy(0), intervals: [{ busy: 5, healthy: false }, { busy: 5, healthy: true }] }, now).winner).toBeUndefined();
    expect(choose([small], live, healthy(0), now + 2_000).winner).toBeUndefined();
    expect(choose([small], live, healthy(0), now - 1).winner).toBeUndefined();
  });

  it("obeys the first bulk CPU gate even with a lane holder, and allows a healthy lane at external saturation", () => {
    const job = ticket("job", bulk()), small = ticket("small", bounded());
    const cold: Evidence = { ...healthy(100), cpuState: "cold", intervals: [] };
    const highOnce: Evidence = { ...healthy(100), intervals: [{ busy: 90, healthy: true }] };
    expect(choose([job, small], [], cold, now).winner).toBeUndefined();
    expect(choose([job, small], [], highOnce, now).winner).toBeUndefined();
    expect(choose([job, small], [], healthy(100), now).winner).toBe(small.id);
    expect(choose([job, small], [], { ...healthy(100), memory: "unknown" }, now).winner).toBeUndefined();
    expect(choose([job], [active("lane", bounded())], healthy(85), now).winner).toBe(job.id);
    expect(choose([job], [active("lane", bounded())], healthy(95), now).ranks.job.reason).toBe("cpu-busy");
    expect(choose([job], [], healthy(20), now).winner).toBe(job.id);
  });

  it("keeps incumbent lanes and original costs after a capacity change", () => {
    const job = ticket("job", bulk(1)), small = ticket("small", bounded());
    expect(choose([job, small], [active("large", bulk(8)), active("lane", bounded(2))], healthy(0, 8), now).winner).toBeUndefined();
    expect(choose([job], [active("large", bulk(8))], healthy(0, 18), now).winner).toBe(job.id);
    expect(choose([job], [active("slot-1.lock", bulk())], healthy(0), now).ranks.job.reason).toBe("bulk-budget");
  });
});
