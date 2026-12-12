import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { nativeLock, openPrivate, prepareDirectory, tryLock, type Lock, type OpenFile } from "./admission-files.ts";
import { Headroom, SAMPLE_MS, type HeadroomOptions } from "./headroom.ts";
import { hasLivePermit } from "./permits.ts";

export interface Claim {
  /** Duplicate into the job's descriptor 3; do not close or unlock it directly. */
  fd: number;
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
  headroom?: HeadroomOptions;
}

function writeTimestamp(fd: number, now: number): void {
  fs.ftruncateSync(fd, 0); // This file is not a lock file; callers hold the admission lock.
  const text = `${now}\n`;
  if (fs.writeSync(fd, text, 0, "utf8") !== text.length) throw new Error("Incomplete heavy-job admission timestamp");
}

function admissionAge(fd: number, now: number): number {
  const bytes = Buffer.alloc(32);
  const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
  const text = bytes.toString("utf8", 0, size);
  const last = Number(text);
  if (Number.isSafeInteger(last) && last >= 0 && last <= now && text === `${last}\n`) return now - last;
  writeTimestamp(fd, now);
  return 0;
}

const CONTENTION_MS = 500;
const CONTENTION_JITTER_MS = 100;
type Attempt = Claim | { reason: string; waitMs: number };

/** Coordinates opt-in finite jobs, with kernel lock lifetimes owned by open descriptors. */
export class Admission {
  readonly #options: AdmissionOptions;

  constructor(options: AdmissionOptions = {}) {
    this.#options = options;
  }

  async acquire(signal: AbortSignal, onReason: (reason: string) => void): Promise<Claim> {
    signal.throwIfAborted();
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Heavy-job admission requires Unix file ownership and locks");
    const { directory, lock = nativeLock(), wait = (ms, signal) => delay(ms, undefined, { signal }), headroom } = this.#options;
    const dir = prepareDirectory(directory, uid);
    const policy = new Headroom(headroom);
    let reason: string | undefined;
    for (;;) {
      const attempt = await this.#attempt(dir, uid, lock, policy, signal);
      if ("fd" in attempt) {
        if (signal.aborted) {
          try { attempt.releaseSlot(); } finally { attempt.releaseAdmission(); }
          signal.throwIfAborted();
        }
        return attempt;
      }
      signal.throwIfAborted();
      // A short mutex collision does not change the reason the job is unable to run.
      if (attempt.reason !== reason && (reason === undefined || attempt.reason !== "waiting for host admission")) {
        onReason(reason = attempt.reason);
      }
      signal.throwIfAborted();
      await wait(attempt.waitMs, signal);
    }
  }

  async #attempt(dir: string, uid: number, lock: NonNullable<AdmissionOptions["lock"]>, policy: Headroom, signal: AbortSignal): Promise<Attempt> {
    const admission = await tryLock(dir, "admission.lock", uid, lock, signal);
    if (!admission) {
      // The short lock usually clears quickly. Spread retries across sessions.
      const random = this.#options.random ?? Math.random;
      const jitter = Math.floor(random() * (2 * CONTENTION_JITTER_MS + 1)) - CONTENTION_JITTER_MS;
      return { reason: "waiting for host admission", waitMs: CONTENTION_MS + jitter };
    }
    let slot: OpenFile | undefined;
    let timestamp: OpenFile | undefined;
    let handedOff = false;
    try {
      if (await hasLivePermit(dir, uid, lock, signal)) return { reason: "waiting for host capacity", waitMs: SAMPLE_MS };
      let occupied = 0;
      for (const name of ["slot-1.lock", "slot-2.lock"]) {
        const probe = await tryLock(dir, name, uid, lock, signal);
        if (!probe) occupied++;
        else if (slot) probe.close();
        else slot = probe;
      }
      // Full slots are likely to stay full, so check at the slower sampling cadence
      // without actually sampling; never keep admission locked while waiting.
      if (!slot) return { reason: "both heavy-job slots are occupied", waitMs: SAMPLE_MS };

      await policy.sample(signal);
      signal.throwIfAborted();
      const now = (this.#options.now ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid heavy-job admission clock");
      if (occupied === 1) timestamp = openPrivate(dir, "last-admission", uid);
      const age = timestamp ? admissionAge(timestamp.fd, now) : 0;
      const reason = policy.blockedReason(occupied, age);
      if (reason) return { reason: /^CPU \d+%$/u.test(reason) ? "CPU busy" : reason, waitMs: SAMPLE_MS };
      timestamp ??= openPrivate(dir, "last-admission", uid);
      writeTimestamp(timestamp.fd, now);
      timestamp.close();
      handedOff = true;
      return { fd: slot.fd, releaseAdmission: admission.close, releaseSlot: slot.close };
    } finally {
      try { timestamp?.close(); }
      finally {
        if (!handedOff) {
          try { slot?.close(); } finally { admission.close(); }
        }
      }
    }
  }
}
