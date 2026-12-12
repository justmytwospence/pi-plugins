import { COOLDOWN_MS, SAMPLE_MS, type Capacity, type Pressure } from "./headroom.ts";

export type Load = "bulk" | "bounded";
export interface Demand { load: Load; workers?: number }
export interface Ticket { id: string; demand: Demand; joined: number; renewed: number }
export interface ActivePermit { name: string; load: Load; workers?: number }

export const REASONS = {
  "cpu-busy": "CPU busy",
  "memory": "Waiting for memory",
  "sampling": "Sampling host",
  "readings-unavailable": "Host readings unavailable",
  "bulk-budget": "Bulk budget in use",
  "lane-in-use": "Small-job lane in use",
  "earlier-in-lane": "Earlier job in lane",
  "bulk-cooldown": "Bulk cooldown",
} as const;
export type Reason = keyof typeof REASONS;
export interface Rank { load: Load; ahead: number; reason?: Reason }
export interface Evidence extends Pressure {
  sampledAt: number;
  capacity: Capacity;
  lastBulkLaunch?: number;
}
export interface Decision extends Evidence {
  active: string[];
  ranks: Record<string, Rank>;
  winner?: string;
}

/** Effective lane and current budget charge, without losing a declared worker count. */
export function normalizeDemand(demand: Demand, { lane, bulk }: Capacity): Demand & { cost: number } {
  if (demand.load === "bounded" && (demand.workers ?? 1) <= lane) {
    return { ...demand, cost: demand.workers ?? 1 };
  }
  return { ...demand, load: "bulk", cost: Math.min(bulk, demand.workers ?? bulk) };
}

function occupancy(active: readonly ActivePermit[], cap: Capacity) {
  let bulk = 0, lane = false;
  for (const job of active) {
    // A running lane holder stays in its original lane even if capacity shrinks.
    if (job.load === "bounded") lane = true;
    // Unknown (including legacy locks) or oversize demand is exclusive at any capacity.
    else bulk += Math.min(cap.bulk, job.workers ?? cap.bulk);
  }
  return { bulk, lane, any: active.length > 0 };
}

function capacityBlock(request: Load, cost: number, active: ReturnType<typeof occupancy>, cap: Capacity): Reason | undefined {
  if (request === "bounded" && (active.lane || (cap.cpu === 1 && active.any))) return "lane-in-use";
  if (request === "bulk" && (active.bulk + cost > cap.bulk || (cap.cpu === 1 && active.any))) return "bulk-budget";
}

/** If neither FIFO head can fit, a sensor read cannot enable an admission. */
export function canFit(tickets: readonly Ticket[], permits: readonly ActivePermit[], cap: Capacity): boolean {
  const active = occupancy(permits, cap);
  const seen = new Set<Load>();
  for (const ticket of tickets) {
    const { load, cost } = normalizeDemand(ticket.demand, cap);
    if (seen.has(load)) continue;
    seen.add(load);
    if (!capacityBlock(load, cost, active, cap)) return true;
  }
  return false;
}

function firstGate({ cpuState, intervals }: Pressure): Reason | undefined {
  if (cpuState === "cold" || cpuState === "skipped") return "sampling";
  const latest = intervals.at(-1);
  if (latest && latest.busy >= 90) {
    if (intervals.length < 2) return "sampling";
    if (intervals[0].busy >= 90) return "cpu-busy";
  }
}

function requireHealthy({ cpuState, memory, intervals }: Pressure): Reason | undefined {
  if (memory === "critical" || memory === "middle") return "memory";
  if (memory === "unknown" || cpuState === "unavailable") return "readings-unavailable";
  if (intervals.length !== 2 || !intervals.every((sample) => sample.healthy)) return "sampling";
}

function pressureBlock(load: Load, cost: number, active: ReturnType<typeof occupancy>, evidence: Evidence, now: number): Reason | undefined {
  const { sampledAt, memory, intervals, capacity: cap, lastBulkLaunch } = evidence;
  if (now < sampledAt || now - sampledAt >= SAMPLE_MS) return "sampling";
  if (memory === "critical") return "memory";
  if (active.any) {
    const unhealthy = requireHealthy(evidence);
    if (unhealthy) return unhealthy;
  }
  if (load === "bounded" && cap.cpu > 1) {
    if (memory === "middle") return "memory";
    if (memory === "unknown" || evidence.cpuState === "unavailable") return "readings-unavailable";
    if (!requireHealthy(evidence)) return; // Healthy serial-lane exception, even at 100% CPU.
  }
  if (load === "bounded" || !active.bulk) return firstGate(evidence);

  const free = Math.floor(cap.cpu * (100 - Math.max(...intervals.map(({ busy }) => busy))) / 100);
  if (free < cost) return "cpu-busy";
  if (lastBulkLaunch === undefined || now - lastBulkLaunch < COOLDOWN_MS) return "bulk-cooldown";
}

/** No I/O: registration order is authoritative (joined timestamps are not a sort key). */
export function choose(tickets: readonly Ticket[], permits: readonly ActivePermit[], evidence: Evidence, now: number): Decision {
  const cap = evidence.capacity;
  const active = occupancy(permits, cap);
  const ranks: Record<string, Rank> = Object.create(null);
  const counts = { bulk: 0, bounded: 0 };
  let winner: string | undefined;
  for (const ticket of tickets) {
    const { load, cost } = normalizeDemand(ticket.demand, cap);
    const ahead = counts[load]++;
    const reason = evidence.memory === "critical" && now >= evidence.sampledAt && now - evidence.sampledAt < SAMPLE_MS ? "memory"
      : capacityBlock(load, cost, active, cap) ?? (ahead ? "earlier-in-lane" : pressureBlock(load, cost, active, evidence, now));
    ranks[ticket.id] = { load, ahead, ...(reason ? { reason } : {}) };
    if (!reason) winner ??= ticket.id;
  }
  return { ...evidence, active: permits.map(({ name }) => name).sort(), ranks, ...(winner ? { winner } : {}) };
}

export function formatReason(ticket: Pick<Ticket, "id" | "demand">, decision?: Decision): string {
  const rank = decision?.ranks[ticket.id];
  const load = rank?.load ?? ticket.demand.load;
  return `${load}: ${REASONS[rank?.reason ?? "sampling"]}${rank?.ahead ? ` [${rank.ahead} ahead]` : ""}`;
}
