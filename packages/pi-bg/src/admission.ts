import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { nativeLock, openPrivate, prepareDirectory, tryLock, validId, type Lock, type OpenFile } from "./admission-files.ts";
import { Headroom, hostCapacity, SAMPLE_MS, type HeadroomOptions } from "./headroom.ts";
import { createPermit, parseActive, parsePermit, PermitScanner } from "./permits.ts";
import { live, MAX_TICKETS, pruneQueue, readQueue, RENEW_MS, validDemand, writeQueue, type QueueState } from "./queue-state.ts";
import { canFit, choose, formatReason, nominee, type ActivePermit, type Decision, type Demand, type Load, type Ticket } from "./scheduling.ts";

export interface Claim {
  /** Duplicate into the job's descriptor 3; do not close or unlock it directly. */
  fd: number;
  effectiveLoad?: Load;
  releaseAdmission(): void;
  releaseSlot(): void;
}

export interface AdmissionOptions {
  directory?: string;
  /** Return false only for contention; throw for backend errors. */
  lock?: Lock;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Source of contention jitter, in [0, 1). */
  random?: () => number;
  now?: () => number;
  availableParallelism?: () => number;
  headroom?: HeadroomOptions;
}

function writeTimestamp(fd: number, now: number): void {
  fs.ftruncateSync(fd, 0); // This file is not a lock file; callers hold the admission lock.
  const text = `${now}\n`;
  if (fs.writeSync(fd, text, 0, "utf8") !== text.length) throw new Error("Incomplete heavy-job admission timestamp");
}

function lastLaunch(dir: string, uid: number, now: number, bulkIncumbent: boolean): number | undefined {
  let file: OpenFile;
  try { file = openPrivate(dir, "last-admission", uid, bulkIncumbent); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  try {
    const bytes = Buffer.alloc(32);
    const size = fs.readSync(file.fd, bytes, 0, bytes.length, 0);
    const text = bytes.toString("utf8", 0, size);
    const last = Number(text);
    if (Number.isSafeInteger(last) && last >= 0 && last <= now && text === `${last}\n`) return last;
    // A legacy incumbent or clock reset without a usable timestamp starts a fresh cooldown.
    if (bulkIncumbent) { writeTimestamp(file.fd, now); return now; }
  } finally { file.close(); }
}

const POLL_MS = 1_000;
const CONTENTION_MS = 250;
const JITTER_MS = 100;
const sameLease = (a: Ticket, b: Ticket) => a.id === b.id && a.joined === b.joined && a.renewed === b.renewed
  && a.demand.load === b.demand.load && a.demand.workers === b.demand.workers;
const fresh = (decision: Pick<Decision, "sampledAt">, now: number) => now >= decision.sampledAt && now - decision.sampledAt < SAMPLE_MS;
const sameActive = (a: string[], b: string[]) => a.length === b.length && a.every((name, i) => name === b[i]);

function snapshotNominee({ tickets, decision }: QueueState, now: number): string | undefined {
  if (!decision || !fresh(decision, now)) return;
  const active: ActivePermit[] = [];
  for (const name of decision.active) {
    const permit = parseActive(name);
    if (!permit) return;
    active.push(permit);
  }
  return nominee(tickets, active, decision, now);
}

/** Coordinates opt-in finite jobs, with kernel lock lifetimes owned by open descriptors. */
export class Admission {
  readonly #options: AdmissionOptions;
  readonly #permits = new PermitScanner();

  constructor(options: AdmissionOptions = {}) { this.#options = options; }

  #now(): number {
    const now = this.#options.now?.() ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid heavy-job admission clock");
    return now;
  }

  async acquire(signal: AbortSignal, onReason: (reason: string) => void, demand: Demand = { load: "bulk" }, id: string = randomUUID()): Promise<Claim> {
    signal.throwIfAborted();
    if (!validId(id) || !validDemand(demand)) throw new Error("Invalid heavy-job queue request");
    demand = { ...demand };
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Heavy-job admission requires Unix file ownership and locks");
    const { directory, lock = nativeLock(), wait = (ms, signal) => delay(ms, undefined, { signal }), headroom, random = Math.random,
      availableParallelism } = this.#options;
    const dir = prepareDirectory(directory, uid);
    const policy = new Headroom(headroom);
    let mine: Ticket | undefined;
    let lastEvaluation: number | undefined;
    let shown: string | undefined;
    const reset = () => { lastEvaluation = undefined; policy.reset(); };
    const myTicket = (state: QueueState) => state.tickets.find((ticket) => ticket.id === id);
    const owns = (ticket: Ticket | undefined): ticket is Ticket => !!ticket && !!mine && sameLease(ticket, mine);
    const due = (now: number) => lastEvaluation === undefined || now < lastEvaluation || now - lastEvaluation >= SAMPLE_MS;
    const discard = (state: QueueState) => writeQueue(dir, uid, { version: 2, tickets: state.tickets });

    const attempt = async (admission: OpenFile): Promise<Claim | undefined> => {
      let permit: OpenFile | undefined;
      let handedOff = false;
      try {
        const initial = this.#now();
        const raw = readQueue(dir, uid);
        let state = pruneQueue(raw, initial);
        let ticket = myTicket(state);
        if (!owns(ticket)) {
          if (ticket) throw new Error("Duplicate heavy-job queue ticket");
          if (state.tickets.length === MAX_TICKETS) throw new Error("Heavy-job queue is full");
          ticket = { id, demand, joined: initial, renewed: initial };
          state = { version: 2, tickets: [...state.tickets, ticket] };
          writeQueue(dir, uid, state); // Durably register even if this evaluation can grant immediately.
          mine = ticket;
          reset();
        } else if (initial - ticket.renewed >= RENEW_MS) {
          const renewed = { ...ticket, renewed: initial };
          state = { ...state, tickets: state.tickets.map((entry) => entry === ticket ? renewed : entry) };
          writeQueue(dir, uid, state);
          mine = ticket = renewed;
        } else if (state !== raw) writeQueue(dir, uid, state);

        const leading = state.tickets[0] === ticket;
        if (leading && !due(initial)) return;
        if (!leading) reset();
        const nomination = leading ? undefined : state.decision;
        if (!leading && (!nomination || snapshotNominee(state, initial) !== id)) return;

        const active = await this.#permits.active(dir, uid, lock, signal, initial);
        if (active.some(({ name }) => parsePermit(name)?.id === id)) throw new Error("Duplicate live heavy-job permit");
        const sampledAt = this.#now();
        if (sampledAt < initial || !live(ticket, sampledAt)) return;
        const lastBulkLaunch = lastLaunch(dir, uid, sampledAt, active.some((job) => job.load === "bulk"));
        const names = active.map(({ name }) => name).sort();
        let decision: Decision;
        let verifiedCapacity: number;
        if (nomination) {
          if (!fresh(nomination, sampledAt) || !sameActive(nomination.active, names) || nomination.lastBulkLaunch !== lastBulkLaunch) {
            discard(state);
            return;
          }
          // Always reread memory. Unknown readings still allow the first bulk fallback
          // on an empty host, but warning and critical readings block all starts.
          const memory = await policy.readMemory(signal);
          const cap = hostCapacity(availableParallelism);
          const capacity = cap.cpu <= nomination.capacity.cpu ? cap : nomination.capacity;
          verifiedCapacity = cap.cpu;
          decision = choose(state.tickets, active, { sampledAt: nomination.sampledAt, cpuState: nomination.cpuState,
            intervals: nomination.intervals, memory, capacity, ...(lastBulkLaunch !== undefined ? { lastBulkLaunch } : {}) }, this.#now());
          if (nominee(state.tickets, active, decision, this.#now()) !== id) { discard(state); return; }
        } else {
          if (lastEvaluation !== undefined && sampledAt < lastEvaluation) policy.reset();
          lastEvaluation = sampledAt;
          const capacity = hostCapacity(availableParallelism);
          verifiedCapacity = capacity.cpu;
          const pressure = canFit(state.tickets, active, capacity) ? await policy.sample(signal) : policy.reset();
          if (!pressure) return; // Monotonic sampling cadence did not elapse (e.g. wall clock jumped).
          const now = this.#now();
          if (!fresh({ sampledAt }, now) || !live(ticket, now)) { policy.reset(); discard(state); return; }
          decision = choose(state.tickets, active, { ...pressure, sampledAt, capacity,
            ...(lastBulkLaunch !== undefined ? { lastBulkLaunch } : {}) }, now);
          if (decision.winner !== id) { writeQueue(dir, uid, { ...state, decision }); return; }
        }

        signal.throwIfAborted();
        const effectiveLoad = decision.ranks[id].load;
        permit = await createPermit(dir, uid, lock, signal, id, { ...demand, load: effectiveLoad });
        const now = this.#now();
        if (!fresh(decision, now) || !live(ticket, now) || hostCapacity(availableParallelism).cpu < verifiedCapacity
          || nominee(state.tickets, active, choose(state.tickets, active, decision, now), now) !== id) {
          discard(state);
          return;
        }
        signal.throwIfAborted();
        if (effectiveLoad === "bulk") {
          const stamp = openPrivate(dir, "last-admission", uid);
          try { writeTimestamp(stamp.fd, now); } finally { stamp.close(); }
        }
        writeQueue(dir, uid, { version: 2, tickets: state.tickets.filter((entry) => entry !== ticket) });
        mine = undefined;
        handedOff = true;
        return { fd: permit.fd, effectiveLoad, releaseSlot: permit.close, releaseAdmission: admission.close };
      } finally {
        if (!handedOff) {
          try { permit?.close(); } finally { admission.close(); }
        }
      }
    };

    try {
      for (;;) {
        signal.throwIfAborted();
        const now = this.#now();
        const state = readQueue(dir, uid);
        const entry = myTicket(state);
        const lead = state.tickets[0]?.id === id;
        if (!lead) reset();
        const needsLock = !owns(entry) || state.tickets.some((ticket) => !live(ticket, now))
          || now - entry.renewed >= RENEW_MS || (lead && due(now))
          || snapshotNominee(state, now) === id;
        let view = state;
        let contention = false;
        if (needsLock) {
          const admission = await tryLock(dir, "admission.lock", uid, lock, signal);
          contention = admission === undefined;
          const claim = admission && await attempt(admission);
          if (claim) {
            if (signal.aborted) {
              try { claim.releaseSlot(); } finally { claim.releaseAdmission(); }
              signal.throwIfAborted();
            }
            return claim;
          }
          view = readQueue(dir, uid);
        }
        signal.throwIfAborted();
        // Lease invalidation alone should not flicker the last local reason. Stale snapshots
        // can explain a wait but cannot be redeemed.
        if (view.decision?.ranks[id] || shown === undefined) {
          const reason = formatReason({ id, demand }, view.decision);
          if (reason !== shown) onReason(shown = reason);
        }
        signal.throwIfAborted();
        const jitter = Math.floor(random() * (JITTER_MS + 1));
        const poll = POLL_MS + jitter;
        const untilEvaluation = view.tickets[0]?.id === id && lastEvaluation !== undefined
          ? Math.max(1, lastEvaluation + SAMPLE_MS - this.#now()) : poll;
        await wait(contention ? CONTENTION_MS + jitter : Math.min(poll, untilEvaluation), signal);
      }
    } catch (error) {
      if (mine) {
        // Never use the cancelled signal for unregistering, nor replace the original error.
        const cleanup = AbortSignal.timeout(1_000);
        try {
          for (;;) {
            const admission = await tryLock(dir, "admission.lock", uid, lock, cleanup);
            if (!admission) { await delay(50, undefined, { signal: cleanup }); continue; }
            try {
              const raw = readQueue(dir, uid);
              const state = pruneQueue(raw, this.#now());
              const ticket = myTicket(state);
              if (owns(ticket)) discard({ version: 2, tickets: state.tickets.filter((entry) => entry !== ticket) });
              else if (state !== raw) writeQueue(dir, uid, state);
            } finally { admission.close(); }
            break;
          }
        } catch { /* fail closed; abandoned tickets expire */ }
      }
      throw error;
    }
  }
}
