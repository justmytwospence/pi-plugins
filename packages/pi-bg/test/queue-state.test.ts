import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { capacity } from "../src/headroom.ts";
import { LEASE_MS, live, pruneQueue, QUEUE_FILE, readQueue, writeQueue, type QueueState } from "../src/queue-state.ts";
import { choose, nominee, type ActivePermit, type Ticket } from "../src/scheduling.ts";

const collision = vi.hoisted(() => "00000000-0000-4000-8000-000000000999");
vi.mock("node:crypto", async (importOriginal) => ({ ...await importOriginal<typeof import("node:crypto")>(), randomUUID: () => collision }));

const uid = process.getuid!();
const roots: string[] = [];
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ticket = (n: number, joined = 100_000, renewed = joined): Ticket => ({ id: id(n), demand: { load: n % 2 ? "bulk" : "bounded", workers: n }, joined, renewed });
const now = 110_000;
function fixture() {
  const dir = fs.mkdtempSync(fileURLToPath(new URL("../.queue-test-", import.meta.url)));
  roots.push(dir);
  const file = path.join(dir, QUEUE_FILE);
  return { dir, file, raw: (value: unknown) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }) };
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function queue(): QueueState {
  const tickets = [ticket(3), ticket(2), ticket(1)];
  const decision = choose(tickets, [{ name: "slot-1.lock", load: "bulk" }], {
    capacity: capacity(18), sampledAt: now, cpuState: "valid", memory: "healthy",
    intervals: [{ busy: 85, healthy: true }, { busy: 85, healthy: true }], lastBulkLaunch: now - 9_000,
  }, now);
  // Persisted decisions from older schedulers may still contain the legacy reason.
  decision.ranks[id(3)] = { load: "bulk", ahead: 0, reason: "bulk-budget" };
  decision.ranks[id(1)] = { load: "bulk", ahead: 1, reason: "bulk-budget" };
  decision.winner = id(2);
  return { version: 2, tickets, decision };
}

describe("queue-v2 state", () => {
  it("round-trips the closed anonymous decision, keeps registration order, and defaults only when missing", () => {
    const { dir, file } = fixture();
    expect(readQueue(dir, uid)).toEqual({ version: 2, tickets: [] });
    const state = queue();
    writeQueue(dir, uid, state);
    expect(readQueue(dir, uid)).toEqual(state);
    expect(state.decision?.winner).toBe(id(2));
    expect(state.decision?.ranks[id(1)]).toEqual({ load: "bulk", ahead: 1, reason: "bulk-budget" });
    expect(fs.statSync(file).mode & 0o7777).toBe(0o600);
  });

  it("round-trips a backfill hint beside legacy holders without persisting a non-head winner", () => {
    const { dir } = fixture();
    const tickets: Ticket[] = [
      { id: id(1), demand: { load: "bulk" }, joined: now, renewed: now },
      { id: id(2), demand: { load: "bulk", workers: 1 }, joined: now, renewed: now },
    ];
    const active: ActivePermit[] = [{ name: "slot-1.lock", load: "bulk" }, { name: "slot-2.lock", load: "bulk" }];
    const decision = choose(tickets, active, {
      capacity: capacity(18), sampledAt: now, cpuState: "valid", memory: "healthy",
      intervals: [{ busy: 30, healthy: true }, { busy: 30, healthy: true }], lastBulkLaunch: now - 4_000,
    }, now);
    expect(decision.winner).toBeUndefined();
    expect(decision.ranks[id(1)]).toEqual({ load: "bulk", ahead: 0, reason: "bulk-budget" });
    expect(decision.ranks[id(2)]).toEqual({ load: "bulk", ahead: 1, reason: "earlier-in-lane" });
    const state: QueueState = { version: 2, tickets, decision };
    writeQueue(dir, uid, state);
    const stored = readQueue(dir, uid);
    expect(nominee(stored.tickets, active, stored.decision!, now)).toBe(id(2));
    expect(stored).toEqual(state);
    const legacyHead = choose(tickets, active.slice(0, 1), decision, now);
    expect(legacyHead.winner).toBe(id(1));
    writeQueue(dir, uid, { ...state, decision: legacyHead });
    expect(readQueue(dir, uid).decision).toEqual(legacyHead);
  });

  it("drops every expired or future lease and invalidates only on changed membership", () => {
    const state = queue();
    expect(pruneQueue(state, now)).toBe(state);
    const tickets = [ticket(1, now - LEASE_MS), ticket(2, now - 1, now + 1), ticket(3, now + 1), ticket(4, now - LEASE_MS + 1)];
    expect(tickets.map((entry) => live(entry, now))).toEqual([false, false, false, true]);
    expect(pruneQueue({ ...state, tickets }, now)).toEqual({ version: 2, tickets: [tickets[3]] });
  });

  it("fails closed on invalid IDs, sizes, duplicate entries, malformed snapshots and extra fields", () => {
    const { dir, raw } = fixture();
    const state = queue();
    const decision = state.decision!;
    const [first, second] = state.tickets;
    const bad = [
      null, {}, { ...state, version: 1 }, { ...state, label: "private label" },
      { version: 2, tickets: Array.from({ length: 257 }, (_, i) => ticket(i + 1)) },
      { version: 2, tickets: [first, first] },
      ...["../path", id(1).replace("4000", "5000"), id(1).replace("8000", "a001").toUpperCase()].map((id) => ({ version: 2, tickets: [{ ...first, id }] })),
      ...[0, -1, 65536, "1", 2.25, null].map((workers) => ({ version: 2, tickets: [{ ...first, demand: { load: "bulk", workers } }] })),
      { version: 2, tickets: [{ ...second, renewed: second.joined - 1 }] },
      { version: 2, tickets: [{ ...second, joined: -1 }] },
      { version: 2, tickets: [{ ...second, joined: 0.2 }] },
      { ...state, decision: { ...decision, sampledAt: -1 } },
      { ...state, decision: { ...decision, sampledAt: 1e20 } },
      { ...state, decision: { ...decision, lastBulkLaunch: now + 1 } },
      { ...state, decision: { ...decision, cpuState: "valid", intervals: [] } },
      { ...state, decision: { ...decision, intervals: [{ busy: 100.1, healthy: true }] } },
      { ...state, decision: { ...decision, capacity: { cpu: 18, lane: 9, bulk: 9 } } },
      { ...state, decision: { ...decision, active: ["slot-2.lock", "slot-1.lock"] } },
      { ...state, decision: { ...decision, active: ["slot-1.lock", "slot-1.lock"] } },
      { ...state, decision: { ...decision, active: [`permit-${id(9)}-bounded-all.lock`] } },
      { ...state, decision: { ...decision, active: [`permit-${id(9)}-bounded-1.lock`, `permit-${id(9)}-bulk-all.lock`] } },
      { ...state, decision: { ...decision, winner: first.id } },
      { ...state, decision: { ...decision, pgid: 11 } },
      { ...state, decision: { ...decision, ranks: { ...decision.ranks, [first.id]: { load: "bulk", ahead: 2, reason: "bulk-budget" } } } },
      { ...state, decision: { ...decision, ranks: { ...decision.ranks, [first.id]: { load: "bulk", ahead: 0, reason: "CPU 95%" } } } },
    ];
    for (const value of bad) {
      raw(value);
      expect(() => readQueue(dir, uid), JSON.stringify(value).slice(0, 100)).toThrow(/Invalid heavy-job queue state/);
    }
  });

  it("rejects oversized or invalid JSON without rewriting it", () => {
    const { dir, file } = fixture();
    const oversized = " ".repeat(256 * 1024 + 1);
    fs.writeFileSync(file, oversized, { mode: 0o600 });
    expect(() => readQueue(dir, uid)).toThrow(/size limit/);
    expect(fs.readFileSync(file, "utf8")).toBe(oversized);
    fs.writeFileSync(file, "{broken");
    expect(() => readQueue(dir, uid)).toThrow(SyntaxError);
    expect(fs.readFileSync(file, "utf8")).toBe("{broken");
  });

  it("refuses unsafe file ownership, modes, symlinks and hardlinks without replacing them", () => {
    const { dir, file } = fixture();
    const target = path.join(dir, "target");
    fs.writeFileSync(target, "untouched", { mode: 0o600 });
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      link(target, file);
      expect(() => readQueue(dir, uid)).toThrow();
      expect(() => writeQueue(dir, uid, queue())).toThrow();
      expect(fs.readFileSync(file, "utf8")).toBe("untouched");
      fs.unlinkSync(file);
    }
    writeQueue(dir, uid, queue());
    expect(() => readQueue(dir, uid + 1)).toThrow(/Unsafe/);
    fs.chmodSync(file, 0o644);
    expect(() => readQueue(dir, uid)).toThrow(/Unsafe/);
    expect(() => writeQueue(dir, uid, queue())).toThrow(/Unsafe/);
  });

  it("refuses unsafe directory aliases and directory modes", () => {
    const { dir } = fixture();
    const alias = path.join(fixture().dir, "alias");
    fs.symlinkSync(dir, alias);
    expect(() => readQueue(alias, uid)).toThrow(/Unsafe.*directory/);
    expect(() => writeQueue(alias, uid, queue())).toThrow(/Unsafe.*directory/);
    fs.chmodSync(dir, 0o755);
    expect(() => readQueue(dir, uid)).toThrow(/Unsafe.*directory/);
  });

  it("never deletes a colliding temporary name or replaces the existing snapshot", () => {
    const { dir, file, raw } = fixture();
    raw({ version: 2, tickets: [] });
    const temp = path.join(dir, `.tmp-${collision}`);
    fs.writeFileSync(temp, "other writer", { mode: 0o600 });
    expect(() => writeQueue(dir, uid, queue())).toThrow(/EEXIST/);
    expect(readQueue(dir, uid)).toEqual({ version: 2, tickets: [] });
    expect(fs.readFileSync(temp, "utf8")).toBe("other writer");
    expect(fs.existsSync(file)).toBe(true);
  });
});
