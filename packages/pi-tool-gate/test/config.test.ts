import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { projectConfigFile } from "../src/project-config.ts";

const defaults: Record<string, unknown> = { enabled: true, jev: { model: "jev-latest", timeoutMs: 1500 }, list: ["a"] };

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Fresh temp dirs for the user and project locations, with the env pointed at them. */
function setup() {
  const root = mkdtempSync("/tmp/config-");
  dirs.push(root);
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "pi"));
  const cwd = path.join(root, "project");
  mkdirSync(cwd);
  return { cwd, root };
}

function write(file: string, content: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

test("user file, then this project's central file: each merged on top of the last", () => {
  const { cwd, root } = setup();
  const files: Array<[string, Record<string, unknown>]> = [
    [path.join(root, "pi", "x.json"), { source: "pi-user", jev: { model: "user", timeoutMs: 2 }, list: ["b"] }],
    [projectConfigFile(cwd, "x.json"), { source: "project", list: ["c", "d"] }],
  ];
  expect(loadConfig("x", defaults, cwd)).toEqual(defaults);
  for (const [file, value] of files) {
    write(file, value);
    expect(loadConfig("x", defaults, cwd).source).toBe(value.source);
  }
  expect(loadConfig("x", defaults, cwd)).toEqual({
    enabled: true,
    jev: { model: "user", timeoutMs: 2 },
    list: ["c", "d"],
    source: "project",
  });
});

test("a repository's own .pi and .agents files are not read", () => {
  const { cwd } = setup();
  write(path.join(cwd, ".pi", "x.json"), { enabled: false });
  write(path.join(cwd, ".agents", "x.json"), { enabled: false });
  expect(loadConfig("x", defaults, cwd)).toEqual(defaults);
});

test("invalid files are skipped and unknown keys kept", () => {
  const { cwd, root } = setup();
  write(path.join(root, "pi", "x.json"), "{ not json");
  write(projectConfigFile(cwd, "x.json"), "[1, 2]");
  expect(loadConfig("x", defaults, cwd)).toEqual(defaults);
  write(path.join(root, "pi", "x.json"), { enabled: false, other: { harness: "opencode" } });
  expect(loadConfig("x", defaults, cwd)).toEqual({ ...defaults, enabled: false, other: { harness: "opencode" } });
});

test("a malformed field keeps the lower-precedence value", () => {
  const { cwd, root } = setup();
  write(path.join(root, "pi", "x.json"), { enabled: false, jev: { model: "shared", timeoutMs: 2 }, list: ["b"] });
  write(projectConfigFile(cwd, "x.json"), { enabled: "no", jev: "off", list: [1, 2], extra: { timeoutMs: "x" } });
  expect(loadConfig("x", defaults, cwd)).toEqual({ enabled: false, jev: { model: "shared", timeoutMs: 2 }, list: ["b"], extra: { timeoutMs: "x" } });
  write(projectConfigFile(cwd, "x.json"), { jev: { model: 3, timeoutMs: Number.NaN }, list: "c" });
  expect(loadConfig("x", defaults, cwd)).toEqual({ enabled: false, jev: { model: "shared", timeoutMs: 2 }, list: ["b"] });
});
