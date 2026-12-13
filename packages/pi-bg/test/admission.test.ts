import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setImmediate as flush, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Admission, type AdmissionOptions, type Claim } from "../src/admission.ts";
import { tryLock } from "../src/admission-files.ts";
import { capacity, parseLinuxMemory, type HostReading } from "../src/headroom.ts";
import { hasLivePermit, PermitScanner } from "../src/permits.ts";
import { readQueue, writeQueue } from "../src/queue-state.ts";
import { choose, type Demand } from "../src/scheduling.ts";

const uid = process.getuid!();
const roots: string[] = [];
function fixtureDir() {
  const dir = fs.mkdtempSync(fileURLToPath(new URL("../.admission-test-", import.meta.url)));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const permit = (n: number, suffix = "bulk-all") => `permit-${id(n)}-${suffix}.lock`;
const bulk: Demand = { load: "bulk" };
const bounded: Demand = { load: "bounded" };
const quiet = () => {};
const missing = () => ({});
const linux = (some: number, full: number, available = 100) => parseLinuxMemory(`some avg10=${some}\nfull avg10=${full}\n`, `MemTotal: 1000 kB\nMemAvailable: ${available * 10} kB\n`);
function healthy(now: number, busy = 30): HostReading {
  return { cpu: { total: 10_000 + now, idle: 5_000 + now * (100 - busy) / 100 }, memory: linux(0, 0) };
}
function release(claim: Claim) {
  try { claim.releaseSlot(); } finally { claim.releaseAdmission(); }
}
function inode(fd: number) {
  try { return fs.fstatSync(fd, { bigint: true }).ino; } catch { return undefined; }
}

function fake() {
  const directory = fixtureDir();
  let now = 100_000, cores = 18, reads = 0;
  const busy = new Set<string>();
  const held = new Map<string, number>();
  const calls: string[] = [];
  const waiters = new Set<{ at: number; wake: () => void }>();
  const lock: NonNullable<AdmissionOptions["lock"]> = (fd) => {
    const ino = inode(fd);
    const name = fs.readdirSync(directory).find((name) => fs.lstatSync(path.join(directory, name), { bigint: true }).ino === ino)!;
    if (!name) throw new Error("unknown fd");
    calls.push(name);
    if (name !== "admission.lock") {
      expect(inode(held.get("admission.lock")!)).toBe(fs.statSync(path.join(directory, "admission.lock"), { bigint: true }).ino);
    }
    const last = held.get(name);
    if (busy.has(name) || (last !== undefined && last !== fd && inode(last) === ino)) return false;
    held.set(name, fd);
    return true;
  };
  const options: AdmissionOptions = {
    directory, lock, now: () => now, availableParallelism: () => cores, random: () => 0,
    headroom: { now: () => now, read: () => { reads++; return healthy(now); } },
    wait: (ms, signal) => new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const entry = { at: now + ms, wake: () => { remove(); resolve(); } };
      const cancel = () => { remove(); reject(signal.reason); };
      function remove() { waiters.delete(entry); signal.removeEventListener("abort", cancel); }
      signal.addEventListener("abort", cancel, { once: true });
      waiters.add(entry);
    }),
  };
  return {
    directory, options, calls, busy, held, now: () => now, reads: () => reads,
    cores: (n: number) => { cores = n; },
    advance: (ms: number) => { now += ms; },
    async step(ms = 1_000) { now += ms; for (const item of waiters) if (item.at <= now) item.wake(); await flush(); },
    async steps(n: number) { for (let i = 0; i < n; i++) await this.step(); },
    active(name: string) { fs.writeFileSync(path.join(directory, name), "", { mode: 0o600 }); busy.add(name); },
    queue: () => readQueue(directory, uid),
  };
}

describe("adaptive admission", () => {
  it("registers before probing and hands over independently releasable descriptors", async () => {
    const f = fake();
    f.options.headroom = { read: () => { expect(f.queue().tickets.map(({ id }) => id)).toEqual([id(1)]); return {}; } };
    const controller = new AbortController();
    const claim = await new Admission(f.options).acquire(controller.signal, quiet, bulk, id(1));
    try {
      expect(f.queue().tickets).toEqual([]);
      expect(f.calls).toEqual(["admission.lock", permit(1)]);
      expect(claim.effectiveLoad).toBe("bulk");
      expect(claim.fd).toBe(f.held.get(permit(1)));
      expect(fs.readFileSync(path.join(f.directory, "last-admission"), "utf8")).toBe(`${f.now()}\n`);
      controller.abort(); // After handoff the caller owns both releases.
      claim.releaseAdmission(); claim.releaseAdmission();
      expect(inode(f.held.get("admission.lock")!)).toBeUndefined();
      expect(fs.fstatSync(claim.fd).isFile()).toBe(true);
      claim.releaseSlot(); claim.releaseSlot();
      expect(inode(claim.fd)).toBeUndefined();
    } finally { release(claim); }
  });

  it("keeps the observer reader: live v2 defers legacy; released v2 is reaped and legacy inodes survive", async () => {
    const f = fake();
    const signal = new AbortController().signal;
    const file = path.join(f.directory, "slot-1.lock");
    fs.writeFileSync(file, "preserved", { mode: 0o600 });
    const slot = fs.statSync(file).ino;
    f.options.headroom = { read: missing };
    const claim = await new Admission(f.options).acquire(signal, quiet, { load: "bulk", workers: 8 }, id(4));
    claim.releaseAdmission();
    const check = async () => {
      const mutex = await tryLock(f.directory, "admission.lock", uid, f.options.lock!, signal);
      expect(mutex).toBeDefined();
      try {
        if (await hasLivePermit(f.directory, uid, f.options.lock!, signal)) return "Waiting for host capacity";
        const legacy = await tryLock(f.directory, "slot-1.lock", uid, f.options.lock!, signal);
        if (!legacy) throw new Error("legacy slot unavailable");
        try { expect(fs.fstatSync(legacy.fd).ino).toBe(slot); } finally { legacy.close(); }
        return "legacy admitted";
      } finally { mutex?.close(); }
    };
    try { expect(await check()).toBe("Waiting for host capacity"); } finally { release(claim); }
    expect(await check()).toBe("legacy admitted");
    expect(fs.existsSync(path.join(f.directory, permit(4, "bulk-8")))).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("preserved");
  });

  it("backfills a narrow follower behind two legacy holders, then admits the head after release", async () => {
    const f = fake(), controller = new AbortController();
    f.active("slot-1.lock"); f.active("slot-2.lock");
    const claims: Claim[] = [], times: number[] = [], order: number[] = [];
    const start = (demand: Demand, n: number) => new Admission(f.options).acquire(controller.signal, quiet, demand, id(n))
      .then((claim) => { claims.push(claim); times.push(f.now()); order.push(n); claim.releaseAdmission(); });
    const tasks = [start(bulk, 1), start({ load: "bulk", workers: 1 }, 2)];
    const done = Promise.allSettled(tasks);
    try {
      await flush();
      for (let i = 0; i < 100 && claims.length < 1; i++) await f.step(250);
      expect(order).toEqual([2]);
      expect(f.queue().decision?.winner).toBeUndefined();
      f.busy.delete("slot-1.lock");
      for (let i = 0; i < 100 && claims.length < 2; i++) await f.step(250);
      expect(order).toEqual([2, 1]);
      expect(claims.map((claim) => claim.effectiveLoad)).toEqual(["bulk", "bulk"]);
      expect(f.reads()).toBeGreaterThanOrEqual(3);
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(4_000);
      expect(f.queue().tickets).toEqual([]);
      expect(f.busy.has("slot-2.lock")).toBe(true);
      for (const name of ["slot-1.lock", "slot-2.lock"]) expect(fs.existsSync(path.join(f.directory, name))).toBe(true);
    } finally {
      controller.abort(); for (const claim of claims) release(claim); await done;
    }
  });

  it("recovers from saturation with one evaluator and staggers multiple bulk waiters", async () => {
    const f = fake(), controller = new AbortController();
    f.active("slot-1.lock");
    let busy = 100;
    const reads: number[] = [], claims: Claim[] = [], times: number[] = [];
    const tasks = Array.from({ length: 3 }, (_, i) => {
      const headroom = { now: f.now, read: () => { reads.push(i); return healthy(f.now(), busy); } };
      return new Admission({ ...f.options, headroom }).acquire(controller.signal, quiet, { load: "bulk", workers: 1 }, id(i + 1))
        .then((claim) => { claims.push(claim); times.push(f.now()); claim.releaseAdmission(); });
    });
    const done = Promise.allSettled(tasks);
    try {
      await flush(); await f.steps(10);
      expect(claims).toHaveLength(0);
      expect(new Set(reads)).toEqual(new Set([0]));
      expect(f.queue().tickets).toHaveLength(3);
      busy = 30;
      for (let i = 0; i < 160 && claims.length < 3; i++) await f.step(250);
      expect(claims).toHaveLength(3);
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(4_000);
      expect(times[2] - times[1]).toBeGreaterThanOrEqual(4_000);
      expect(f.busy.has("slot-1.lock")).toBe(true);
    } finally {
      controller.abort(); for (const claim of claims) release(claim); await done;
    }
  });

  it("uses one pressure evaluator across six waiting sessions with no lock held during waits", async () => {
    const f = fake(), controller = new AbortController();
    const reads: number[] = [];
    const tasks = Array.from({ length: 6 }, (_, i) => {
      const headroom = { now: f.now, read: () => { reads.push(i); return { ...healthy(f.now()), memory: linux(0, 5) }; } };
      return new Admission({ ...f.options, headroom }).acquire(controller.signal, quiet, bulk, id(i + 1));
    });
    const done = Promise.allSettled(tasks);
    await flush();
    for (let i = 0; i < 480; i++) {
      expect(inode(f.held.get("admission.lock")!)).toBeUndefined();
      await f.step(250);
    }
    expect(f.queue().tickets).toHaveLength(6);
    expect(reads.length).toBeGreaterThan(40);
    expect(reads.length).toBeLessThanOrEqual(61);
    expect(new Set(reads)).toEqual(new Set([0]));
    controller.abort();
    expect((await done).every((outcome) => outcome.status === "rejected")).toBe(true);
  });

  it("replays an 18-CPU saturated host and redeems only one bounded nomination", async () => {
    const f = fake(), controller = new AbortController();
    f.options.headroom = { now: f.now, read: () => healthy(f.now(), 100) };
    f.active(permit(9, "bulk-8")); f.active(permit(10, "bulk-8"));
    const reasons: string[] = [];
    const head = new Admission(f.options).acquire(controller.signal, quiet, { load: "bulk", workers: 1 }, id(1));
    const headDone = head.catch((error) => error);
    await flush();
    const begin = f.now();
    let first: Claim | undefined, second: Claim | undefined;
    const a = new Admission(f.options).acquire(controller.signal, quiet, bounded, id(2)).then((claim) => first = claim);
    const aDone = a.catch((error) => error);
    await flush();
    const b = new Admission(f.options).acquire(controller.signal, (reason) => reasons.push(reason), bounded, id(3)).then((claim) => second = claim);
    const bDone = b.catch((error) => error);
    try {
      await flush();
      for (let i = 0; i < 32 && !first; i++) await f.step(250);
      expect(first, JSON.stringify(f.queue())).toBeDefined();
      expect(f.now() - begin).toBeLessThanOrEqual(8_000);
      first!.releaseAdmission();
      for (let i = 0; i < 32 && !reasons.includes("bounded: CPU busy"); i++) await f.step(250);
      expect(second).toBeUndefined();
      expect(reasons).toContain("bounded: CPU busy");
      expect(f.queue().tickets.map(({ id }) => id)).toEqual([id(1), id(3)]);
      first!.releaseSlot();
      for (let i = 0; i < 32 && !second; i++) await f.step(250);
      expect(second, JSON.stringify(f.queue())).toBeDefined();
    } finally {
      if (first) release(first);
      if (second) release(second);
      controller.abort();
      await Promise.all([aDone, bDone]);
    }
    expect(await headDone).toMatchObject({ name: "AbortError" });
  });

  it("shares two small units across sessions and requires release for a third", async () => {
    const f = fake(), controller = new AbortController();
    const claims: Claim[] = [], order: number[] = [];
    const pending = Array.from({ length: 3 }, (_, i) => new Admission(f.options)
      .acquire(controller.signal, quiet, bounded, id(i + 1))
      .then((claim) => { claims.push(claim); order.push(i); claim.releaseAdmission(); }));
    const done = Promise.allSettled(pending);
    try {
      await flush();
      for (let i = 0; i < 64 && claims.length < 2; i++) await f.step(250);
      await f.steps(5);
      expect(order).toEqual([0, 1]);
      expect(f.queue().tickets.map(({ id }) => id)).toEqual([id(3)]);
      claims[0].releaseSlot();
      for (let i = 0; i < 64 && claims.length < 3; i++) await f.step(250);
      expect(order).toEqual([0, 1, 2]);
    } finally {
      controller.abort(); for (const claim of claims) release(claim); await done;
    }
  });

  it("checks each newly seen job even with an owner heartbeat; only verified jobs can be retained by it", async () => {
    const f = fake(), scanner = new PermitScanner();
    const dir = path.join(f.directory, "activity-v1");
    fs.mkdirSync(dir, { mode: 0o700 });
    const owner = path.join(dir, `owner-${id(17)}.json`);
    const heartbeat = (jobs = [{ id: id(1), state: "running" }]) => fs.writeFileSync(owner, JSON.stringify({ version: 1, renewedAt: f.now(), jobs }), { mode: 0o600 });
    const signal = new AbortController().signal;
    const scan = async () => {
      const mutex = await tryLock(f.directory, "admission.lock", uid, f.options.lock!, signal);
      try { return (await scanner.active(f.directory, uid, f.options.lock!, signal, f.now())).map(({ name }) => name); }
      finally { mutex?.close(); }
    };
    f.active(permit(1)); heartbeat();
    expect(await scan()).toEqual([permit(1)]);
    f.busy.delete(permit(1)); // Heartbeats can conservatively retain but cannot grant.
    f.active(permit(2)); f.busy.delete(permit(2));
    heartbeat([{ id: id(1), state: "running" }, { id: id(2), state: "running" }]);
    expect(await scan()).toEqual([permit(1)]);
    expect(f.calls.filter((name) => name === permit(1))).toHaveLength(1);
    expect(f.calls.filter((name) => name === permit(2))).toHaveLength(1);
    f.advance(15_000);
    expect(await scan()).toEqual([]);
    f.active(permit(1)); heartbeat();
    expect(await scan()).toEqual([permit(1)]);
    fs.unlinkSync(owner);
    expect(await scan()).toEqual([permit(1)]); // A dead owner isn't proof of an unlocked permit.
    expect(f.calls.filter((name) => name === permit(1))).toHaveLength(4);
  });

  it("starts cold after a crashed head's lease expires", async () => {
    const f = fake();
    const joined = f.now();
    writeQueue(f.directory, uid, { version: 2, tickets: [{ id: id(1), joined, renewed: joined, demand: bulk }] });
    const pending = new Admission(f.options).acquire(new AbortController().signal, quiet, bulk, id(2));
    await flush();
    expect(f.reads()).toBe(0);
    await f.steps(15);
    expect(f.reads()).toBe(1);
    expect(f.queue().tickets.map(({ id }) => id)).toEqual([id(2)]);
    await f.steps(2);
    release(await pending);
  });

  it("rejoins at the tail after a frozen lease instead of inheriting its old place", async () => {
    const f = fake(), controller = new AbortController();
    f.options.headroom = { now: f.now, read: () => healthy(f.now(), 100) };
    f.active("slot-1.lock");
    const pending = new Admission(f.options).acquire(controller.signal, quiet, bulk, id(1)).catch((error) => error);
    try {
      await flush();
      const original = f.queue().tickets[0];
      f.advance(1_000);
      // A second session registered while this waiter was frozen.
      const mutex = await tryLock(f.directory, "admission.lock", uid, f.options.lock!, controller.signal);
      try {
        writeQueue(f.directory, uid, { version: 2, tickets: [original, { id: id(2), demand: bulk, joined: f.now(), renewed: f.now() }] });
      } finally { mutex?.close(); }
      await f.step(14_000);
      expect(f.queue().tickets.map(({ id }) => id)).toEqual([id(2), id(1)]);
      expect(f.queue().tickets[1].joined).toBe(original.joined + 15_000);
    } finally {
      controller.abort(); await pending;
    }
  });

  it("publishes one stable CPU reason across changing saturated readings", async () => {
    const f = fake(), controller = new AbortController();
    let reads = 0;
    f.options.headroom = { now: f.now, read: () => ({
      cpu: { total: f.now(), idle: 1_000 + reads++ * 50 }, memory: linux(0, 0),
    }) };
    const reasons: string[] = [];
    const done = new Admission(f.options).acquire(controller.signal, (reason) => reasons.push(reason), bulk, id(1)).catch((error) => error);
    try {
      await flush(); await f.steps(10);
      expect(reasons).toEqual(["bulk: Sampling host", "bulk: CPU busy"]);
    } finally {
      controller.abort(); await done;
    }
  });

  it("prunes future tickets when a new waiter sees clock rollback", async () => {
    const f = fake();
    const joined = f.now();
    writeQueue(f.directory, uid, { version: 2, tickets: [{ id: id(1), joined, renewed: joined, demand: bulk }] });
    f.advance(-1_000);
    f.options.headroom = { read: missing };
    release(await new Admission(f.options).acquire(new AbortController().signal, quiet, bulk, id(2)));
    expect(f.queue().tickets).toEqual([]);
  });

  it.each(["memory", "age", "stale", "occupancy", "capacity", "cooldown", "valid"] as const)("rechecks %s at redemption", async (change) => {
    const f = fake(), controller = new AbortController();
    const begin = f.now();
    f.active(permit(8));
    fs.writeFileSync(path.join(f.directory, "last-admission"), `${begin}\n`, { mode: 0o600 });
    writeQueue(f.directory, uid, { version: 2, tickets: [{ id: id(1), joined: begin, renewed: begin, demand: bulk }] });
    let held: Claim | undefined, reads = 0;
    f.options.headroom = { read: () => {
      reads++;
      if (change === "age") f.advance(2_000);
      return { ...healthy(f.now()), memory: change === "memory" ? linux(0, 5) : linux(0, 0) };
    } };
    const pending = new Admission(f.options).acquire(controller.signal, quiet, { load: "bounded", workers: 2 }, id(2)).then((claim) => held = claim);
    const done = pending.catch((error) => error);
    await flush();
    const state = f.queue();
    const decision = choose(state.tickets, [{ name: permit(8), load: "bulk" }], {
      capacity: capacity(18), sampledAt: begin, cpuState: "valid", memory: "healthy",
      intervals: [{ busy: 80, healthy: true }, { busy: 80, healthy: true }], lastBulkLaunch: begin,
    }, begin);
    expect(decision.winner).toBe(id(2));
    writeQueue(f.directory, uid, { ...state, decision });
    if (change === "occupancy") f.active(permit(9, "bounded-1"));
    if (change === "capacity") f.cores(2);
    if (change === "cooldown") fs.writeFileSync(path.join(f.directory, "last-admission"), `${begin - 1}\n`);
    await f.step(change === "stale" ? 2_000 : 1_000);
    if (change === "valid") {
      expect(held?.effectiveLoad).toBe("bounded");
      expect(reads).toBe(1);
      expect(fs.readFileSync(path.join(f.directory, "last-admission"), "utf8")).toBe(`${begin}\n`);
      release(held!);
    } else {
      expect(held).toBeUndefined();
      expect(reads).toBe(["memory", "age", "capacity"].includes(change) ? 1 : 0);
      if (change !== "stale") expect(f.queue().decision).toBeUndefined();
    }
    controller.abort(); await done;
  });

  it.each(["memory", "age", "stale", "occupancy", "capacity", "cooldown", "cancel", "valid"] as const)("rechecks backfill %s under the lock", async (change) => {
    const f = fake(), controller = new AbortController(), first = new AbortController();
    const begin = f.now(), launched = begin - 4_000, old = change === "age" ? begin - 58_500 : begin;
    const head = { id: id(1), joined: old, renewed: begin, demand: bulk };
    const narrow: Demand = { load: "bulk", workers: 1 };
    const incumbent = { name: permit(8), load: "bulk" as const };
    f.active(incumbent.name);
    fs.writeFileSync(path.join(f.directory, "last-admission"), `${launched}\n`, { mode: 0o600 });
    writeQueue(f.directory, uid, { version: 2, tickets: [head] });
    let reads = 0;
    f.options.headroom = { read: () => {
      reads++;
      if (change === "age") f.advance(500);
      return { ...healthy(f.now()), memory: change === "memory" ? linux(0, 5) : linux(0, 0) };
    } };
    const claims: Claim[] = [], order: number[] = [];
    const start = (n: number, signal: AbortSignal) => new Admission(f.options).acquire(signal, quiet, narrow, id(n))
      .then((claim) => { claims.push(claim); order.push(n); claim.releaseAdmission(); });
    const a = start(2, first.signal);
    await flush();
    const done = Promise.allSettled([a, start(3, controller.signal)]);
    try {
      await flush();
      const state = f.queue();
      expect(state.tickets.map(({ id }) => id)).toEqual([id(1), id(2), id(3)]);
      const decision = choose(state.tickets, [incumbent], {
        capacity: capacity(18), sampledAt: begin, cpuState: "valid", memory: "healthy",
        intervals: [{ busy: 85, healthy: true }, { busy: 85, healthy: true }], lastBulkLaunch: launched,
      }, begin);
      expect(decision.winner).toBeUndefined();
      expect(decision.ranks[id(1)].reason).toBe("cpu-busy");
      writeQueue(f.directory, uid, { ...state, decision });
      if (change === "occupancy") f.active(permit(9, "bulk-1"));
      if (change === "capacity") f.cores(2);
      if (change === "cooldown") fs.writeFileSync(path.join(f.directory, "last-admission"), `${begin}\n`);
      if (change === "cancel") first.abort();
      await f.step(change === "stale" ? 2_000 : 1_000);
      expect(order).toEqual(change === "valid" ? [2] : []);
      expect(reads).toBe(["memory", "age", "capacity", "valid"].includes(change) ? 1 : 0);
      expect(f.queue().tickets.some(({ id: value }) => value === id(3))).toBe(true);
      if (change === "valid") expect(fs.readFileSync(path.join(f.directory, "last-admission"), "utf8")).toBe(`${begin + 1_000}\n`);
    } finally {
      first.abort(); controller.abort(); for (const claim of claims) release(claim); await done;
    }
  });

  it("fails closed on a helper error and preserves the error across unregister and reload", async () => {
    const f = fake();
    f.active("slot-2.lock");
    const error = new Error("lock helper exit 71");
    const lock = f.options.lock!;
    f.options.lock = (fd, signal) => {
      const result = lock(fd, signal);
      if (f.calls.at(-1) === "slot-2.lock") throw error;
      return result;
    };
    f.options.headroom = { read: () => { throw new Error("must not sample"); } };
    const acquire = () => new Admission(f.options).acquire(new AbortController().signal, quiet, bulk, id(1));
    await expect(acquire()).rejects.toBe(error);
    expect(f.queue().tickets).toEqual([]);
    expect(inode(f.held.get("admission.lock")!)).toBeUndefined();
    f.options.lock = lock;
    f.options.headroom = { read: missing };
    f.busy.delete("slot-2.lock");
    release(await acquire()); release(await acquire());
  });

  it.each(["grant", "sample"])("closes probes and unregisters if aborted during %s", async (stage) => {
    const f = fake(), controller = new AbortController();
    const sentinel = new Error("cancelled");
    const lock = f.options.lock!;
    f.options.lock = (fd, signal) => {
      const result = lock(fd, signal);
      if (stage === "grant" && f.calls.at(-1) === permit(1)) controller.abort(sentinel);
      return result;
    };
    f.options.headroom = { read: () => { if (stage === "sample") controller.abort(sentinel); return {}; } };
    await expect(new Admission(f.options).acquire(controller.signal, quiet, bulk, id(1))).rejects.toBe(sentinel);
    expect(f.queue().tickets).toEqual([]);
    for (const fd of f.held.values()) expect(inode(fd)).toBeUndefined();
  });

  it("routes an oversized bounded declaration to bulk without changing its worker count", async () => {
    const f = fake(); f.cores(8); f.options.headroom = { read: missing };
    const claim = await new Admission(f.options).acquire(new AbortController().signal, quiet, { load: "bounded", workers: 9 }, id(1));
    try {
      expect(claim.effectiveLoad).toBe("bulk");
      expect(f.calls).toContain(permit(1, "bulk-9"));
    } finally { release(claim); }
  });

  it("refuses unsafe directories, legacy and v2 files, malformed names, and duplicate live identities", async () => {
    const f = fake();
    const acquire = (directory = f.directory) => new Admission({ ...f.options, directory }).acquire(AbortSignal.timeout(500), quiet, bulk, id(1));
    const link = path.join(fixtureDir(), "link");
    fs.symlinkSync(f.directory, link);
    await expect(acquire(link)).rejects.toThrow(/Unsafe.*directory/);
    await expect(acquire(path.join(link, "child"))).rejects.toThrow(/Unsafe.*directory/);
    fs.chmodSync(f.directory, 0o755);
    await expect(acquire()).rejects.toThrow(/Unsafe.*directory/);
    fs.chmodSync(f.directory, 0o700);
    const target = path.join(f.directory, "target");
    fs.writeFileSync(target, "untouched", { mode: 0o600 });
    for (const name of ["admission.lock", "slot-2.lock", permit(2)]) {
      const file = path.join(f.directory, name);
      fs.symlinkSync(target, file);
      await expect(acquire()).rejects.toMatchObject({ code: "ELOOP" });
      fs.unlinkSync(file); fs.linkSync(target, file);
      await expect(acquire()).rejects.toThrow(/Unsafe.*file/);
      fs.unlinkSync(file);
    }
    const malformed = path.join(f.directory, permit(2, "bounded-all"));
    fs.writeFileSync(malformed, "", { mode: 0o600 });
    await expect(acquire()).rejects.toThrow(/permit filename/);
    fs.unlinkSync(malformed);
    f.active(permit(1));
    await expect(acquire()).rejects.toThrow(/Duplicate live/);
    expect(fs.readFileSync(target, "utf8")).toBe("untouched");
  });
});

const unix = process.platform === "darwin" || process.platform === "linux";
function nativeOptions(directory: string, read: (now: number) => HostReading = healthy): AdmissionOptions {
  let now = 100_000;
  return {
    directory, now: () => now, headroom: { now: () => now, read: () => read(now) }, availableParallelism: () => 18, random: () => 0,
    wait: async (ms, signal) => { await delay(10, undefined, { signal }); now += ms; },
  };
}
function killGroup(pid: number) {
  try { process.kill(-pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}
function holdSlot(claim: Claim) {
  const shell = spawn("/bin/sh", ["-c", "sleep 10 & wait"], { detached: true, stdio: ["ignore", "ignore", "ignore", claim.fd] });
  claim.releaseAdmission();
  return shell;
}
async function stopShell(shell?: ChildProcess) {
  if (shell?.pid && shell.exitCode === null && shell.signalCode === null) {
    const exit = once(shell, "exit");
    killGroup(shell.pid);
    await exit;
  }
}
function nextReason(test: (reason: string) => boolean) {
  let notify!: (reason: string) => void;
  const reached = new Promise<string>((resolve) => { notify = resolve; });
  return { reached, reason: (reason: string) => { if (test(reason)) notify(reason); } };
}

describe.skipIf(!unix || process.env.PI_TEST_FULL !== "1")("native admission locks", () => {
  it("does not truncate legacy files or leak a permit when a granted payload cannot spawn", async () => {
    const directory = fixtureDir();
    const state = path.join(directory, "slot-1.lock");
    fs.writeFileSync(state, "ignored stale metadata", { mode: 0o600 });
    const admission = new Admission(nativeOptions(directory, missing));
    const claim = await admission.acquire(AbortSignal.timeout(2_000), quiet, bulk, id(1));
    try {
      expect(fs.fstatSync(claim.fd).ino).toBe(fs.statSync(path.join(directory, permit(1))).ino);
      const child = spawn(path.join(directory, "absent"), [], { stdio: ["ignore", "ignore", "ignore", claim.fd] });
      expect((await once(child, "error"))[0]).toMatchObject({ code: "ENOENT" });
    } finally { release(claim); }
    release(await admission.acquire(AbortSignal.timeout(2_000), quiet, bulk, id(1)));
    expect(fs.readFileSync(state, "utf8")).toBe("ignored stale metadata");
  });

  it("lets two capped shells overlap, but neither a third nor a cancelled sentinel starts", async () => {
    const admission = new Admission(nativeOptions(fixtureDir(), (now) => healthy(now, 30)));
    const signal = AbortSignal.timeout(3_000), controller = new AbortController();
    const capped: Demand = { load: "bulk", workers: 8 };
    const first = await admission.acquire(signal, quiet, capped);
    let second: Claim | undefined;
    let one: ChildProcess | undefined, two: ChildProcess | undefined;
    try {
      one = holdSlot(first);
      await once(one, "spawn");
      second = await admission.acquire(signal, quiet, capped);
      two = holdSlot(second);
      await once(two, "spawn");
      expect(one.exitCode).toBeNull(); expect(two.exitCode).toBeNull();
      const held = nextReason((reason) => reason.includes("Bulk budget in use"));
      let sentinel = false;
      const pending = admission.acquire(AbortSignal.any([signal, controller.signal]), held.reason, capped).then((claim) => { sentinel = true; release(claim); });
      const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await Promise.race([held.reached, pending]);
      controller.abort(); await rejection;
      await stopShell(one); first.releaseSlot();
      release(await admission.acquire(signal, quiet, capped));
      expect(sentinel).toBe(false);
    } finally {
      controller.abort(); release(first); if (second) release(second);
      await Promise.all([stopShell(one), stopShell(two)]);
    }
  });

  it("keeps an inherited fd 3 live after owner crash, then reaps after the group's exit", async () => {
    const directory = fixtureDir();
    const url = new URL("../src/admission.ts", import.meta.url).href;
    const owner = spawn(process.execPath, ["--input-type=module", "-e", `
      import { spawn } from "node:child_process";
      import { Admission } from ${JSON.stringify(url)};
      const claim = await new Admission({ directory: process.argv[1], headroom: { read: () => ({}) } })
        .acquire(AbortSignal.timeout(2000), () => {});
      const shell = spawn("/bin/sh", ["-c", "sleep 10 & wait"], {
        detached: true, stdio: ["ignore", "ignore", "ignore", claim.fd],
      });
      shell.once("spawn", () => console.log(shell.pid));
      setInterval(() => {}, 1000);
    `, directory], { cwd: directory, stdio: ["ignore", "pipe", "inherit"] });
    const exit = once(owner, "exit");
    const lines = createInterface(owner.stdout);
    let group: number | undefined;
    try {
      const first = await lines[Symbol.asyncIterator]().next();
      if (first.done || !/^\d+$/.test(first.value)) throw new Error("owner did not report its shell PID");
      group = Number(first.value);
      owner.kill("SIGKILL");
      expect(await exit).toEqual([null, "SIGKILL"]);
      const held = nextReason((reason) => reason === "bulk: Host readings unavailable");
      const pending = new Admission(nativeOptions(directory, missing)).acquire(AbortSignal.timeout(3_000), held.reason, bulk, id(7));
      const firstDecision = await Promise.race([held.reached, pending]);
      if (typeof firstDecision !== "string") {
        release(firstDecision);
        throw new Error("permit became free while the crashed owner's shell still held fd 3");
      }
      killGroup(group); group = undefined;
      release(await pending);
      expect(fs.readdirSync(directory).filter((name) => name.startsWith("permit-"))).toEqual([permit(7)]);
    } finally {
      lines.close();
      if (group !== undefined) killGroup(group);
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await exit;
    }
  });
});
