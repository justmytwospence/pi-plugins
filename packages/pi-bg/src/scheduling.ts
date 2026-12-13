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

/** Effective lane and normalized demand size, without losing a declared worker count. */
export function normalizeDemand(demand: Demand, { lane, bulk }: Capacity): Demand & { cost: number } {
  if (demand.load === "bounded" && (demand.workers ?? 1) <= lane) {
    return { ...demand, cost: demand.workers ?? 1 };
  }
  return { ...demand, load: "bulk", cost: Math.min(bulk, demand.workers ?? bulk) };
}

/** Admission units, not a reservation of physical cores or a runtime quota. */
export function bulkLimit(cap: Capacity): number {
  return Math.max(1, cap.bulk - Math.floor(cap.cpu / 4));
}

export function bulkCharge(workers: number | undefined, cap: Capacity): number {
  return Math.min(workers ?? cap.bulk, Math.ceil(cap.cpu / 4), bulkLimit(cap));
}

function occupancy(active: readonly ActivePermit[], cap: Capacity) {
  let smallUsed = 0, bulkUsed = 0;
  for (const job of active) {
    // A running lane holder stays in its original lane even if capacity shrinks.
    if (job.load === "bounded") smallUsed += job.workers ?? 1;
    else bulkUsed += bulkCharge(job.workers, cap);
  }
  return { smallUsed, bulkUsed, any: active.length > 0 };
}

function costOf({ load, workers, cost }: ReturnType<typeof normalizeDemand>, cap: Capacity): number {
  return load === "bounded" ? cost : bulkCharge(workers, cap);
}

function capacityBlock(load: Load, cost: number, used: ReturnType<typeof occupancy>, cap: Capacity): Reason | undefined {
  const exclusive = cap.cpu === 1 && used.any;
  if (load === "bounded" && (exclusive || used.smallUsed + cost > cap.lane)) return "lane-in-use";
  if (load === "bulk" && (exclusive || used.bulkUsed + cost > bulkLimit(cap))) return "bulk-budget";
}

function narrowBulk(demand: ReturnType<typeof normalizeDemand>, cap: Capacity): boolean {
  return cap.cpu > 1 && demand.load === "bulk" && demand.workers !== undefined && demand.workers <= cap.lane;
}

/** Do not sample if neither a lane head nor a possible backfill can fit. */
export function canFit(tickets: readonly Ticket[], permits: readonly ActivePermit[], cap: Capacity): boolean {
  const used = occupancy(permits, cap);
  const seen = new Set<Load>();
  for (const ticket of tickets) {
    const demand = normalizeDemand(ticket.demand, cap);
    const { load } = demand;
    const candidate = !seen.has(load) || (used.bulkUsed > 0 && narrowBulk(demand, cap));
    seen.add(load);
    if (candidate && !capacityBlock(load, costOf(demand, cap), used, cap)) return true;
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
  if (memory === "critical" || memory === "middle") return "memory";
  const unhealthy = requireHealthy(evidence);
  if (active.any && unhealthy) return unhealthy;
  const free = () => Math.floor(cap.cpu * (100 - Math.max(...intervals.map(({ busy }) => busy))) / 100);
  if (load === "bounded") {
    if (unhealthy === "readings-unavailable") return unhealthy;
    if (cap.cpu === 1) return firstGate(evidence);
    // Only the first one-worker small job may run without measured idle capacity.
    if (cost === 1 && active.smallUsed === 0) return unhealthy ? firstGate(evidence) : undefined;
    if (unhealthy) return unhealthy;
    if (free() < cost) return "cpu-busy";
    return;
  }
  if (active.bulkUsed === 0) return firstGate(evidence);
  if (free() < cost) return "cpu-busy";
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
    const demand = normalizeDemand(ticket.demand, cap);
    const { load } = demand;
    const cost = costOf(demand, cap);
    const ahead = counts[load]++;
    const memoryVeto = (evidence.memory === "critical" || evidence.memory === "middle")
      && now >= evidence.sampledAt && now - evidence.sampledAt < SAMPLE_MS;
    const reason = memoryVeto ? "memory"
      : capacityBlock(load, cost, active, cap) ?? (ahead ? "earlier-in-lane" : pressureBlock(load, cost, active, evidence, now));
    ranks[ticket.id] = { load, ahead, ...(reason ? { reason } : {}) };
    if (!reason) winner ??= ticket.id;
  }
  return { ...evidence, active: permits.map(({ name }) => name).sort(), ranks, ...(winner ? { winner } : {}) };
}

const BACKFILL_AGE_MS = 60_000;

/** Derive a grant hint without encoding a non-head winner in the shared v2 snapshot. */
export function nominee(tickets: readonly Ticket[], active: readonly ActivePermit[], decision: Decision, now: number): string | undefined {
  if (now < decision.sampledAt || now - decision.sampledAt >= SAMPLE_MS) return;
  if (decision.winner) return decision.winner;
  const cap = decision.capacity;
  const used = occupancy(active, cap);
  if (used.bulkUsed === 0 || cap.cpu === 1) return;
  let foundHead = false;
  for (const ticket of tickets) {
    const demand = normalizeDemand(ticket.demand, cap);
    if (demand.load !== "bulk") continue;
    if (!foundHead) {
      const reason = decision.ranks[ticket.id]?.reason;
      if ((reason !== "cpu-busy" && reason !== "bulk-budget") || now < ticket.joined || now - ticket.joined >= BACKFILL_AGE_MS) return;
      foundHead = true;
      continue;
    }
    if (!narrowBulk(demand, cap)) continue;
    const cost = costOf(demand, cap);
    if (!capacityBlock("bulk", cost, used, cap) && !pressureBlock("bulk", cost, used, decision, now)) return ticket.id;
  }
}

export function formatReason(ticket: Pick<Ticket, "id" | "demand">, decision?: Decision): string {
  const rank = decision?.ranks[ticket.id];
  const load = rank?.load ?? ticket.demand.load;
  return `${load}: ${REASONS[rank?.reason ?? "sampling"]}${rank?.ahead ? ` [${rank.ahead} ahead]` : ""}`;
}
