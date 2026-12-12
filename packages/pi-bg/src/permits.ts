import fs from "node:fs";
import path from "node:path";
import { tryLock, type Lock } from "./admission-files.ts";

const PERMIT = /^permit-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-(bulk|bounded)-(all|[1-9][0-9]{0,4})\.lock$/u;

/** Observer-era compatibility: never take a legacy slot alongside a v2 permit.
 * The caller holds admission.lock across enumeration, probe and unlink. */
export async function hasLivePermit(dir: string, uid: number, lock: Lock, signal: AbortSignal): Promise<boolean> {
  const names = fs.readdirSync(dir).filter((name) => name.startsWith("permit-"));
  for (const name of names) {
    const m = PERMIT.exec(name);
    if (!m || (m[2] === "all" ? m[1] !== "bulk" : Number(m[2]) > 65535)) {
      throw new Error("Invalid heavy-job permit filename");
    }
  }
  let busy = false;
  for (const name of names) {
    const probe = await tryLock(dir, name, uid, lock, signal, false);
    if (!probe) {
      busy = true;
      continue;
    }
    try { fs.unlinkSync(path.join(dir, name)); }
    finally { probe.close(); }
  }
  return busy;
}
