import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { mainCheckout, projectConfigDir, projectConfigFile } from "../src/project-config.ts";

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-project-config-"))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: "pipe" });

test("a checkout under home maps to projects/home/<path under home>", () => {
  expect(projectConfigDir(path.join(homedir(), "Projects/x"), "/a")).toBe("/a/projects/home/Projects/x");
  expect(projectConfigDir(homedir(), "/a")).toBe("/a/projects/home");
});

test("a checkout outside home maps to projects/root/<absolute path>", () => {
  expect(projectConfigDir(dir, "/a")).toBe(path.join("/a/projects/root", dir.slice(1)));
});

test("a sibling of home that shares its prefix is not inside home", () => {
  const sibling = `${homedir()}X/y`;
  expect(projectConfigDir(sibling, "/a")).toBe(path.join("/a/projects/root", sibling.slice(1)));
});

test("a linked worktree and its subdirectories map to the main checkout; a plain directory maps to itself", () => {
  const main = path.join(dir, "main");
  mkdirSync(main);
  git(main, "init", "-q");
  git(main, "commit", "--allow-empty", "-qm", "test: fixture");
  const linked = path.join(dir, "linked");
  git(main, "worktree", "add", "-qb", "linked", linked);
  const nested = path.join(linked, "src", "deep");
  mkdirSync(nested, { recursive: true });
  expect(mainCheckout(main)).toBe(main);
  expect(mainCheckout(linked)).toBe(main);
  expect(mainCheckout(nested)).toBe(main);
  expect(projectConfigFile(nested, "x.json", "/a")).toBe(path.join(projectConfigDir(main, "/a"), "x.json"));
  const plain = path.join(dir, "plain");
  mkdirSync(plain);
  expect(mainCheckout(plain)).toBe(plain);
});
