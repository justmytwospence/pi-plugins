import fs from "node:fs";
import path from "node:path";
import { openPrivate, prepareDirectory, readPrivateJson, tryLock, UUID, validId, type Lock } from "./admission-files.ts";
import type { ActivePermit, Demand } from "./scheduling.ts";

const PERMIT = new RegExp(`^permit-(${UUID})-(bulk|bounded)-(all|[1-9][0-9]{0,4})\\.lock$`, "u");
const OWNER = new RegExp(`^owner-${UUID}\\.json$`, "u");
export const LEGACY_SLOTS = ["slot-1.lock", "slot-2.lock"] as const;
export type JobPermit = ActivePermit & { id: string };

export function parsePermit(name: string): JobPermit | undefined {
  const match = PERMIT.exec(name);
  if (!match) return;
  const [, id, load, size] = match;
  if (load !== "bounded" && load !== "bulk") return;
  if (size === "all") return load === "bulk" ? { name, id, load } : undefined;
  const workers = Number(size);
  if (workers <= 65535) return { name, id, load, workers };
}

export function parseActive(name: string): ActivePermit | undefined {
  return LEGACY_SLOTS.some((slot) => slot === name) ? { name, load: "bulk" } : parsePermit(name);
}

/** Caller holds admission.lock; the filename preserves the original declaration. */
export async function createPermit(dir: string, uid: number, lock: Lock, signal: AbortSignal, id: string, demand: Demand) {
  const size = demand.workers ?? (demand.load === "bulk" ? "all" : 1);
  const name = `permit-${id}-${demand.load}-${size}.lock`;
  if (!parsePermit(name)) throw new Error("Invalid heavy-job permit filename");
  const permit = await tryLock(dir, name, uid, lock, signal, "exclusive");
  if (!permit) throw new Error("Unexpected contention on new heavy-job permit");
  return permit;
}

function enumerate(dir: string): JobPermit[] {
  const permits: JobPermit[] = [];
  const ids = new Set<string>();
  for (const name of fs.readdirSync(dir).sort()) {
    if (!/^permit-/i.test(name)) continue;
    const permit = parsePermit(name);
    if (!permit || ids.has(permit.id)) throw new Error("Invalid or duplicate heavy-job permit filename");
    ids.add(permit.id);
    permits.push(permit);
  }
  return permits;
}

/** Private activity heartbeats are retention hints only, never evidence that a job exited. */
function owners(dir: string, uid: number, now: number): Set<string> {
  const ids = new Set<string>();
  const activity = path.join(dir, "activity-v1");
  try {
    prepareDirectory(activity, uid, false);
    for (const name of fs.readdirSync(activity)) {
      if (!OWNER.test(name)) continue;
      try {
        const value = readPrivateJson(activity, name, uid, 256 * 1024) as {
          version?: unknown; renewedAt?: number; jobs?: { id?: unknown; state?: unknown }[];
        } | undefined;
        if (value?.version !== 1 || !Number.isSafeInteger(value.renewedAt) || value.renewedAt! < 0
          || value.renewedAt! > now || now - value.renewedAt! >= 15_000 || !Array.isArray(value.jobs) || value.jobs.length > 256) continue;
        for (const job of value.jobs) {
          if (job?.state === "running" && validId(job.id)) ids.add(job.id);
        }
      } catch { /* invalid hint: require a kernel probe */ }
    }
  } catch { /* missing or unsafe activity directory: require kernel probes */ }
  return ids;
}

export class PermitScanner {
  #verified = new Map<string, string>();

  /** Caller holds admission.lock across enumeration, probe and unlink. */
  async jobs(dir: string, uid: number, lock: Lock, signal: AbortSignal, now?: number): Promise<JobPermit[]> {
    const permits = enumerate(dir);
    const retain = now !== undefined && this.#verified.size ? owners(dir, uid, now) : undefined;
    const active: JobPermit[] = [];
    const verified = new Map<string, string>();
    for (const permit of permits) {
      signal.throwIfAborted();
      const probe = openPrivate(dir, permit.name, uid, false);
      try {
        const stat = fs.fstatSync(probe.fd, { bigint: true });
        const key = `${stat.dev}:${stat.ino}`;
        const cached = retain?.has(permit.id) && this.#verified.get(permit.name) === key;
        const busy = cached || !(await lock(probe.fd, signal));
        signal.throwIfAborted();
        if (busy) {
          active.push(permit);
          verified.set(permit.name, key);
        } else {
          const file = path.join(dir, permit.name);
          const current = fs.lstatSync(file, { bigint: true });
          if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1n) {
            throw new Error("Heavy-job permit replaced during probe");
          }
          fs.unlinkSync(file);
        }
      } finally { probe.close(); }
    }
    this.#verified = verified;
    return active;
  }

  async active(dir: string, uid: number, lock: Lock, signal: AbortSignal, now: number): Promise<ActivePermit[]> {
    const active: ActivePermit[] = await this.jobs(dir, uid, lock, signal, now);
    for (const name of LEGACY_SLOTS) {
      // Do not create a legacy inode, and never remove or replace one.
      signal.throwIfAborted();
      let probe;
      try { probe = openPrivate(dir, name, uid, false); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      try {
        if (!(await lock(probe.fd, signal))) active.push({ name, load: "bulk" });
        signal.throwIfAborted();
      } finally { probe.close(); }
    }
    return active;
  }
}

/** Observer-era reader: never take a legacy slot alongside a v2 permit. */
export async function hasLivePermit(dir: string, uid: number, lock: Lock, signal: AbortSignal): Promise<boolean> {
  return (await new PermitScanner().jobs(dir, uid, lock, signal)).length > 0;
}
