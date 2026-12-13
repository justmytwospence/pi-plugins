import { describe, expect, it } from "vitest";
import { capacity } from "../src/headroom.ts";
import { canFit, choose, formatReason, normalizeDemand, type ActivePermit, type Demand, type Evidence, type Ticket } from "../src/scheduling.ts";

const now = 100_000;
const bulk = (workers?: number): Demand => workers === undefined ? { load: "bulk" } : { load: "bulk", workers };
const bounded = (workers = 1): Demand => ({ load: "bounded", workers });
const ticket = (id: string, demand: Demand): Ticket => ({ id, demand, joined: 0, renewed: now });
const active = (name: string, demand: Demand): ActivePermit => ({ name, ...demand });
const healthy = (busy: number, cap = 18, lastBulkLaunch = now - 4_000): Evidence => ({
  sampledAt: now, capacity: capacity(cap), memory: "healthy", cpuState: "valid",
  intervals: Array.from({ length: 2 }, () => ({ busy, healthy: true })), lastBulkLaunch,
});

describe("measured-headroom admission and serial lane", () => {
  it("uses measured idle headroom rather than summed permit widths", () => {
    const first = ticket("first", bulk(8)), second = ticket("second", bulk(8));
    expect(choose([first], [], healthy(0), now).winner).toBe(first.id);
    expect(choose([second], [active(first.id, first.demand)], healthy(45), now).winner).toBe(second.id);
    expect(choose([second], [active(first.id, first.demand)], healthy(78), now).ranks.second.reason).toBe("cpu-busy");
    expect(choose([second], [active("slot-1.lock", bulk()), active("slot-2.lock", bulk())], healthy(0), now).winner).toBe(second.id);
  });

  it("admits an unknown-width FIFO head ahead of one-worker followers behind legacy holders", () => {
    const unknown = ticket("unknown", bulk()), followers = [ticket("one-a", bulk(1)), ticket("one-b", bulk(1))];
    const held = [active("slot-1.lock", bulk()), active("slot-2.lock", bulk())];
    const decision = choose([unknown, ...followers], held, healthy(0), now);
    expect(canFit([unknown, ...followers], held, capacity(18))).toBe(true);
    expect(decision.winner).toBe("unknown");
    expect(decision.ranks["one-a"]?.reason).toBe("earlier-in-lane");
    expect(normalizeDemand(bulk(), capacity(18))).toEqual({ load: "bulk", cost: 16 });
    expect(normalizeDemand(bulk(65535), capacity(18))).toEqual({ load: "bulk", workers: 65535, cost: 16 });
  });

  it("caps wide demand at a quarter of host CPUs while narrow demand keeps its actual threshold", () => {
    const wide = ticket("wide", bulk(8)), narrow = ticket("narrow", bulk(1));
    expect(choose([wide], [active("running", bulk(16))], healthy(72), now).winner).toBe(wide.id); // 5 idle cores
    expect(choose([wide], [active("running", bulk(16))], healthy(73), now).ranks.wide.reason).toBe("cpu-busy");
    expect(choose([narrow], [active("running", bulk())], healthy(94), now).winner).toBe(narrow.id);
    expect(choose([narrow], [active("running", bulk())], healthy(95), now).ranks.narrow.reason).toBe("cpu-busy");
    expect(choose([wide], [active("running", bulk())], { ...healthy(0), intervals: [{ busy: 0, healthy: true }, { busy: 80, healthy: true }] }, now).ranks.wide.reason).toBe("cpu-busy");
  });

  it("enforces two-interval evidence, cooldown boundaries, saturation and recovery", () => {
    const job = ticket("job", bulk(1)), live = [active("bulk", bulk(1))];
    expect(choose([job], live, { ...healthy(0, 18, now - 3_999), lastBulkLaunch: now - 3_999 }, now).ranks.job.reason).toBe("bulk-cooldown");
    expect(choose([job], live, healthy(0, 18, now - 4_000), now).winner).toBe(job.id);
    expect(choose([job], live, healthy(100), now).ranks.job.reason).toBe("cpu-busy");
    expect(choose([job], live, healthy(0), now + 2_000).ranks.job.reason).toBe("sampling");
    expect(choose([job], live, healthy(0), now - 1).ranks.job.reason).toBe("sampling");
    expect(choose([job], live, { ...healthy(0), intervals: [{ busy: 0, healthy: true }] }, now).ranks.job.reason).toBe("sampling");
  });

  it("preserves memory gates, bounded-lane exception, and single-CPU exclusivity", () => {
    const job = ticket("job", bulk()), smallA = ticket("small-a", bounded()), smallB = ticket("small-b", bounded());
    const live = [active("bulk", bulk(5))];
    const missing: Evidence = { ...healthy(0), cpuState: "unavailable", intervals: [], memory: "unknown" };
    expect(choose([job], [], missing, now).winner).toBe(job.id);
    expect(choose([job], live, missing, now).ranks.job.reason).toBe("readings-unavailable");
    expect(choose([job], live, { ...healthy(0), memory: "critical" }, now).ranks.job.reason).toBe("memory");
    expect(choose([job], live, { ...healthy(0), memory: "middle" }, now).ranks.job.reason).toBe("memory");
    const lane = choose([smallA, smallB], live, healthy(100), now);
    expect(lane.winner).toBe(smallA.id);
    expect(formatReason(smallB, lane)).toBe("bounded: Earlier job in lane [1 ahead]");
    expect(choose([job], [active("lane", bounded())], healthy(0, 1), now).ranks.job.reason).toBe("bulk-budget");
    expect(choose([job], [active("lane", bounded())], healthy(60, 2), now).winner).toBe(job.id);
  });

  it("retains FIFO per effective lane and does not create reservation ghosts after capacity shrink", () => {
    const tickets = [ticket("A", bulk()), ticket("B", bounded(9)), ticket("C", bounded()), ticket("D", bulk(1))];
    const live = [active("running", bulk(1)), active("lane", bounded())];
    const decision = choose(tickets, live, healthy(0), now);
    expect(decision.winner).toBe("A");
    expect(decision.ranks.C?.reason).toBe("lane-in-use");
    expect(decision.ranks.D?.reason).toBe("earlier-in-lane");
    expect(canFit(tickets, live, capacity(18))).toBe(true);
    expect(choose([ticket("job", bulk(1))], [active("large", bulk(8))], healthy(0, 8), now).winner).toBe("job");
  });
});
