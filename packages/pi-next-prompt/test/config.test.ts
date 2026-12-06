import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";
import { projectConfigFile } from "../src/project-config.ts";

const defaults: Record<string, unknown> = { enabled: true, jev: { model: "jev-latest", timeoutMs: 1500 }, list: ["a"] };

/** Fresh temp dirs for the user and project locations, with the env pointed at them. */
function setup() {
  const root = mkdtempSync("/tmp/config-");
  process.env.PI_CODING_AGENT_DIR = path.join(root, "pi");
  const cwd = path.join(root, "project");
  mkdirSync(cwd);
  return { cwd, root };
}

function write(file: string, content: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

test("pi user, then this project's central file: each merged on top of the last", () => {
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
  expect(loadConfig("x", defaults, cwd)).toEqual({ enabled: true, jev: { model: "user", timeoutMs: 2 }, list: ["c", "d"], source: "project" });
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
  write(path.join(root, "pi", "x.json"), { enabled: false, other: { harness: "pi" } });
  expect(loadConfig("x", defaults, cwd)).toEqual({ ...defaults, enabled: false, other: { harness: "pi" } });
});

test("malformed known overrides retain valid lower-precedence values", () => {
  const { cwd, root } = setup();
  write(path.join(root, "pi", "x.json"), { enabled: false, list: ["valid"], jev: { model: "lower", timeoutMs: 20 } });
  write(projectConfigFile(cwd, "x.json"), { enabled: "yes", list: [12], jev: { model: {}, timeoutMs: "forever" } });
  expect(loadConfig("x", defaults, cwd)).toEqual({ enabled: false, list: ["valid"], jev: { model: "lower", timeoutMs: 20 } });
});

