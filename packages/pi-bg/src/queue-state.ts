import { prepareDirectory, readPrivateJson, replacePrivateJson, validId } from "./admission-files.ts";
import { capacity } from "./headroom.ts";
import { parseActive, parsePermit } from "./permits.ts";
import { normalizeDemand, REASONS, type Decision, type Demand, type Ticket } from "./scheduling.ts";

export const QUEUE_FILE = "queue-v2.json";
export const MAX_TICKETS = 256;
export const RENEW_MS = 5_000;
export const LEASE_MS = 15_000;
const LIMIT = 256 * 1024;

export interface QueueState {
  version: 2;
  tickets: Ticket[];
  decision?: Decision;
}

const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exact = (v: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every((key) => Object.hasOwn(v, key)) && Object.keys(v).every((key) => required.includes(key) || optional.includes(key));
const int = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const percent = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;

export function validDemand(value: unknown): value is Demand {
  return record(value) && exact(value, ["load"], ["workers"]) && (value.load === "bulk" || value.load === "bounded")
    && (!Object.hasOwn(value, "workers") || int(value.workers, 1, 65535));
}

function validDecision(d: unknown, tickets: Ticket[]): d is Decision {
  if (!record(d) || !exact(d, ["sampledAt", "capacity", "memory", "cpuState", "intervals", "active", "ranks"], ["lastBulkLaunch", "winner"])
    || !int(d.sampledAt) || !record(d.capacity) || !exact(d.capacity, ["cpu", "bulk", "lane"]) || !int(d.capacity.cpu, 1)
    || !["critical", "middle", "healthy", "unknown"].some((band) => band === d.memory)
    || !["cold", "valid", "unavailable", "skipped"].some((state) => state === d.cpuState)
    || (Object.hasOwn(d, "lastBulkLaunch") && !int(d.lastBulkLaunch, 0, d.sampledAt))
    || !Array.isArray(d.intervals) || !Array.isArray(d.active) || !record(d.ranks) || Object.keys(d.ranks).length !== tickets.length) return false;
  const cap = capacity(d.capacity.cpu);
  if (cap.lane !== d.capacity.lane || cap.bulk !== d.capacity.bulk || d.intervals.length > 2
    || (d.cpuState === "valid" ? d.intervals.length === 0 : d.intervals.length !== 0)) return false;
  for (const interval of d.intervals) {
    if (!record(interval) || !exact(interval, ["busy", "healthy"]) || !percent(interval.busy) || typeof interval.healthy !== "boolean") return false;
  }
  if (d.intervals.length && d.intervals.at(-1).healthy !== (d.memory === "healthy")) return false;
  const ids = new Set<string>();
  let previous = "";
  for (const name of d.active) {
    if (typeof name !== "string" || name <= previous || !parseActive(name)) return false;
    previous = name;
    const id = parsePermit(name)?.id;
    if (id && ids.has(id)) return false;
    if (id) ids.add(id);
  }
  const counts = { bulk: 0, bounded: 0 };
  let winner: string | undefined;
  for (const ticket of tickets) {
    if (ticket.joined > d.sampledAt) return false;
    const rank = d.ranks[ticket.id];
    const { load } = normalizeDemand(ticket.demand, cap);
    if (!record(rank) || !exact(rank, ["load", "ahead"], ["reason"]) || rank.load !== load || rank.ahead !== counts[load]++
      || (Object.hasOwn(rank, "reason") ? typeof rank.reason !== "string" || !Object.hasOwn(REASONS, rank.reason) : rank.ahead !== 0)) return false;
    if (!rank.reason) winner ??= ticket.id;
  }
  return Object.hasOwn(d, "winner") ? winner !== undefined && winner === d.winner : winner === undefined;
}

function validQueue(value: unknown): value is QueueState {
  if (!record(value) || !exact(value, ["version", "tickets"], ["decision"]) || value.version !== 2
    || !Array.isArray(value.tickets) || value.tickets.length > MAX_TICKETS) return false;
  const ids = new Set<string>();
  for (const ticket of value.tickets) {
    if (!record(ticket) || !exact(ticket, ["id", "demand", "joined", "renewed"]) || !validId(ticket.id) || ids.has(ticket.id)
      || !validDemand(ticket.demand) || !int(ticket.joined) || !int(ticket.renewed, ticket.joined)) return false;
    ids.add(ticket.id);
  }
  return !Object.hasOwn(value, "decision") || validDecision(value.decision, value.tickets);
}

export function readQueue(dir: string, uid: number): QueueState {
  const value = readPrivateJson(prepareDirectory(dir, uid, false), QUEUE_FILE, uid, LIMIT);
  if (value === undefined) return { version: 2, tickets: [] };
  if (!validQueue(value)) throw new Error("Invalid heavy-job queue state");
  return value;
}

/** All writes (including lease renewal) must hold admission.lock. */
export function writeQueue(dir: string, uid: number, state: QueueState): void {
  if (!validQueue(state)) throw new Error("Invalid heavy-job queue state");
  replacePrivateJson(prepareDirectory(dir, uid, false), QUEUE_FILE, uid, state, LIMIT);
}

export function live(ticket: Ticket, now: number): boolean {
  return ticket.joined <= now && ticket.renewed <= now && now - ticket.renewed < LEASE_MS;
}

export function pruneQueue(state: QueueState, now: number): QueueState {
  const tickets = state.tickets.filter((ticket) => live(ticket, now));
  return tickets.length === state.tickets.length ? state : { version: 2, tickets };
}
