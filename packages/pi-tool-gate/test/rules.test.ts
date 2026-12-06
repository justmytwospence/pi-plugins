import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { projectConfigDir } from "../src/project-config.ts";
import { MAX_RULES, RULES_FILE, loadRules, parseRules } from "../src/rules.ts";

test("top-level bullets are rules; indented lines continue them; fences are skipped", () => {
  const md = `# Rules

- Never edit generated files in \`dist/\`.
- Migrations are append-only:
  write a new one instead of editing.
* No new runtime dependencies.

\`\`\`
- not a rule
\`\`\`
1. Keep commits atomic.
`;
  expect(parseRules(md)).toEqual([
    "Never edit generated files in `dist/`.",
    "Migrations are append-only: write a new one instead of editing.",
    "No new runtime dependencies.",
    "Keep commits atomic.",
  ]);
});

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Temp dirs for the rules files, env pointed at them; `write` takes a dir and bullets. */
function setup() {
  const root = mkdtempSync("/tmp/rules-");
  roots.push(root);
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "pi"));
  const cwd = path.join(root, "project");
  mkdirSync(cwd);
  const dirs = { project: projectConfigDir(cwd), user: path.join(root, "pi") };
  const write = (dir: string, rules: string[]) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, RULES_FILE), rules.map((rule) => `- ${rule}\n`).join(""));
  };
  return { cwd, dirs, write };
}

test("rules come from this project's central directory, then ~/.pi/agent, without duplicates", () => {
  const { cwd, dirs, write } = setup();
  expect(loadRules(cwd)).toEqual([]);
  write(dirs.user, ["user", "project"]);
  write(dirs.project, ["project"]);
  expect(loadRules(cwd)).toEqual(["project", "user"]);
});

test("a repository's own .pi and .agents rules files are not read", () => {
  const { cwd, dirs, write } = setup();
  write(path.join(cwd, ".pi"), ["repo pi"]);
  write(path.join(cwd, ".agents"), ["repo agents"]);
  write(dirs.user, ["user"]);
  expect(loadRules(cwd)).toEqual(["user"]);
});

test("a project is keyed by its main checkout: a worktree's rules are the main checkout's", () => {
  const { cwd: root, dirs, write } = setup();
  const main = path.join(root, "..", "main");
  mkdirSync(main, { recursive: true });
  write(projectConfigDir(main), ["main rule"]);
  write(projectConfigDir(root), ["root rule"]);
  write(dirs.user, ["user"]);
  const project = { cwd: root, root, main, isGit: true };
  expect(loadRules(project)).toEqual(["main rule", "user"]);
});

test("rules are capped at the maximum across files", () => {
  const { cwd, dirs, write } = setup();
  write(dirs.project, Array.from({ length: MAX_RULES - 1 }, (_, i) => `project ${i}`));
  write(dirs.user, ["user 0", "user 1"]);
  const rules = loadRules(cwd);
  expect(rules).toHaveLength(MAX_RULES);
  expect(rules.at(-1)).toBe("user 0");
});
