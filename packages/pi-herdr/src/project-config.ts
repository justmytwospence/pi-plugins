// Per-project settings live outside the repository, in one user-owned directory per project:
// <agentDir>/projects/home/<main checkout path under $HOME>/ (or projects/root/<absolute path>
// outside home). Linked worktrees share their main checkout's directory. See the site guide
// "Project settings" (guides/project-config). This file is copied byte for byte into every
// package that reads project settings (scripts/test-contracts.mjs).
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
}

function real(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

const mains = new Map<string, string>();

/** The main checkout of the Git work tree holding `cwd` (a linked worktree maps to it); outside Git, `cwd` itself. */
export function mainCheckout(cwd: string): string {
  const launch = path.resolve(cwd);
  const hit = mains.get(launch);
  if (hit) return hit;
  let main = real(launch);
  try {
    const [top, common] = execFileSync("git", ["-C", launch, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], {
      timeout: 2_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).split("\n").map((line) => line.trim());
    if (top && common) main = path.basename(common) === ".git" ? real(path.dirname(common)) : real(top);
  } catch { /* Not a checkout, or Git did not answer: the directory itself. */ }
  mains.set(launch, main);
  return main;
}

/** This project's settings directory for a checkout (already its main checkout). */
export function projectConfigDir(checkout: string, agent = agentDir()): string {
  const abs = real(path.resolve(checkout));
  const rel = path.relative(real(homedir()), abs);
  const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  return inside
    ? path.join(agent, "projects", "home", rel)
    : path.join(agent, "projects", "root", abs.slice(path.parse(abs).root.length));
}

/** `<projectConfigDir(mainCheckout(cwd))>/<file>`. */
export function projectConfigFile(cwd: string, file: string, agent = agentDir()): string {
  return path.join(projectConfigDir(mainCheckout(cwd), agent), file);
}
