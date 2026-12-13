import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Lock = (fd: number, signal: AbortSignal) => boolean | Promise<boolean>;

export const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
export const validId = (id: unknown): id is string => typeof id === "string" && new RegExp(`^${UUID}$`, "u").test(id);
const allowed = new RegExp(`^(?:admission\\.lock|monitor\\.lock|slot-[12]\\.lock|last-admission|queue-v[12]\\.json|job-[0-9]{4}\\.json|sample-[0-9]{4}\\.json|current\\.json|owner-${UUID}\\.json|permit-${UUID}-(?:bulk|bounded)-(?:all|[1-9][0-9]{0,4})\\.lock)$`, "i");
function safeName(name: string): void {
  if (!allowed.test(name)) throw new Error("Invalid private file name");
}
function jsonName(name: string): void {
  safeName(name);
  if (!name.endsWith(".json")) throw new Error("Not a private JSON file");
}
function assertFile(fd: number, uid: number): fs.Stats {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1) throw new Error("Unsafe private file");
  return stat;
}

type Location = { base: string; privateBase?: boolean; parts: string[] };

function defaultLocation(): Location {
  if (process.platform === "darwin") {
    return { base: os.homedir(), parts: ["Library", "Caches", "pi-bg", "admission-v1"] };
  }
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime) return { base: runtime, privateBase: true, parts: ["pi-bg", "admission-v1"] };
  const host = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 16);
  return { base: os.homedir(), parts: [".cache", "pi-bg", "admission-v1", host] };
}

function checkedDirectory(directory: string, uid: number, privateMode: boolean): void {
  const stat = fs.lstatSync(directory);
  const mode = stat.mode & 0o7777;
  // Root-owned sticky ancestors (e.g. /tmp) cannot have our entries replaced by another user.
  const safe = privateMode ? stat.uid === uid && mode === 0o700
    : (stat.uid === uid || stat.uid === 0) && (!(mode & 0o022) || (stat.uid === 0 && !!(mode & 0o1000)));
  if (!stat.isDirectory() || !safe) {
    throw new Error(`Unsafe heavy-job admission directory (symlink, owner, or permissions): ${directory}`);
  }
}

export function prepareDirectory(override: string | undefined, uid: number, create = true): string {
  if (override !== undefined && !path.isAbsolute(override)) throw new Error("Heavy-job admission directory must be absolute");
  const target = override === undefined ? undefined : path.resolve(override);
  const { base, parts, privateBase } = target === undefined ? defaultLocation() : {
    base: path.dirname(target), parts: [path.basename(target)], privateBase: false,
  };
  if (!path.isAbsolute(base)) throw new Error("Heavy-job admission directory must be absolute");
  const resolved = path.resolve(base);
  let directory = path.parse(resolved).root;
  const ancestors = resolved.slice(directory.length).split(path.sep).filter(Boolean);
  checkedDirectory(directory, uid, !!privateBase && ancestors.length === 0);
  for (const [i, part] of ancestors.entries()) {
    directory = path.join(directory, part);
    checkedDirectory(directory, uid, !!privateBase && i === ancestors.length - 1);
  }
  let privateMode = target !== undefined;
  for (const part of parts) {
    directory = path.join(directory, part);
    privateMode ||= part === "pi-bg";
    if (create) {
      try { fs.mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    checkedDirectory(directory, uid, privateMode);
  }
  return directory;
}

export interface OpenFile { fd: number; close(): void }

export function openPrivate(directory: string, name: string, uid: number, create: boolean | "exclusive" = true): OpenFile {
  safeName(name);
  const file = path.join(directory, name);
  const { O_CREAT, O_EXCL, O_RDWR, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, (create ? O_CREAT : 0) | (create === "exclusive" ? O_EXCL : 0)
    | O_RDWR | O_NOFOLLOW | O_NONBLOCK, 0o600);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    fs.closeSync(fd);
  };
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1) {
      throw new Error(`Unsafe heavy-job admission file: ${file}`);
    }
    return { fd, close };
  } catch (error) {
    close();
    throw error;
  }
}

export function nativeLock(): Lock {
  const darwin = process.platform === "darwin";
  if (!darwin && process.platform !== "linux") throw new Error("Heavy-job admission needs macOS lockf or Linux util-linux flock");
  const command = darwin ? "/usr/bin/lockf" : fs.existsSync("/usr/bin/flock") ? "/usr/bin/flock" : "/bin/flock";
  const args = darwin ? ["-s", "-t", "0", "3"] : ["-n", "-E", "75", "3"];
  return (fd, signal) => new Promise<boolean>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "ignore", fd], signal, killSignal: "SIGKILL" });
    let failure: Error | undefined;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 2_000);
    child.on("error", (error) => { failure = error; });
    child.once("close", (code, killedBy) => {
      clearTimeout(timer);
      // Wait for close before unwinding: a cancelled helper must no longer own a duplicate fd.
      if (signal.aborted) return reject(signal.reason);
      if (!timedOut && !failure && (code === 0 || code === 75)) return resolve(code === 0);
      const detail = timedOut ? "timed out" : failure?.message ?? (killedBy ? `killed by ${killedBy}` : `exit ${code}`);
      reject(new Error(`Heavy-job admission lock backend (${command}) failed: ${detail}`));
    });
  });
}

export async function tryLock(directory: string, name: string, uid: number, lock: Lock, signal: AbortSignal, create: boolean | "exclusive" = true) {
  signal.throwIfAborted();
  const file = openPrivate(directory, name, uid, create);
  let granted = false;
  try {
    const acquired = await lock(file.fd, signal);
    signal.throwIfAborted();
    granted = acquired;
    if (granted) return file;
  } finally {
    if (!granted) file.close();
  }
}

/** Missing files return undefined; unsafe and malformed files throw. */
export function readPrivateJson(dir: string, name: string, uid: number, limit: number): unknown | undefined {
  jsonName(name);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid size limit");
  const file = path.join(dir, name);
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    try {
      const stat = fs.fstatSync(fd);
      if (stat.nlink === 0 && attempt === 0) continue;
      assertFile(fd, uid);
      if (stat.size > limit) throw new Error("Private JSON exceeds size limit");
      const buffer = Buffer.alloc(limit + 1);
      let size = 0;
      while (size < buffer.length) {
        const n = fs.readSync(fd, buffer, size, buffer.length - size, size);
        if (!n) break;
        size += n;
      }
      if (fs.fstatSync(fd).nlink === 0 && attempt === 0) continue;
      assertFile(fd, uid);
      if (size > limit) throw new Error("Private JSON exceeds size limit");
      return JSON.parse(buffer.toString("utf8", 0, size));
    } finally { fs.closeSync(fd); }
  }
  throw new Error("Private JSON replaced during read");
}

export function replacePrivateJson(dir: string, name: string, uid: number, value: unknown, limit: number): void {
  jsonName(name);
  const text = JSON.stringify(value);
  if (text === undefined || !Number.isSafeInteger(limit) || limit < 1 || Buffer.byteLength(text) > limit) throw new Error("Invalid private JSON size");
  const temp = path.join(dir, `.tmp-${randomUUID()}`);
  let fd: number | undefined;
  let created = false;
  try {
    fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    created = true;
    assertFile(fd, uid);
    fs.writeFileSync(fd, text);
    fs.closeSync(fd); fd = undefined;
    // Never replace an unsafe existing object (including symlinks and hard links).
    try {
      const existing = fs.openSync(path.join(dir, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try { assertFile(existing, uid); } finally { fs.closeSync(existing); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    fs.renameSync(temp, path.join(dir, name));
    created = false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created) fs.unlinkSync(temp);
  }
}

