import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import extension from "../src/index.ts";
import { projectConfigFile } from "../src/project-config.ts";

let dir: string;
let repo: string;
const oldAgent = process.env.PI_CODING_AGENT_DIR;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-mcp-json-")));
  repo = path.join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
});
afterEach(() => {
  if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
  rmSync(dir, { recursive: true, force: true });
});

function session(trusted = true) {
  const registered = new Map<string, any>();
  const calls: string[] = [];
  const notes: Array<[string, string]> = [];
  let start: (e: unknown, ctx: any) => void = () => {};
  const pi: any = {
    on: (event: string, handler: any) => { if (event === "session_start") start = handler; },
    registerMcpServer: (name: string, config: unknown) => { calls.push(`register ${name}`); registered.set(name, config); },
    unregisterMcpServer: (name: string) => { calls.push(`unregister ${name}`); registered.delete(name); },
  };
  extension(pi);
  const ctx = { cwd: path.join(repo, "sub"), hasUI: true, isProjectTrusted: () => trusted, ui: { notify: (m: string, l: string) => notes.push([m, l]) } };
  mkdirSync(ctx.cwd, { recursive: true });
  return { registered, calls, notes, start: () => start({}, ctx) };
}

const mcp = (value: unknown) => writeFileSync(path.join(repo, ".mcp.json"), typeof value === "string" ? value : JSON.stringify(value));

test("a trusted project's .mcp.json servers are registered, with cwd defaulting to the repository root", () => {
  mcp({ mcpServers: { db: { command: "uvx", args: ["x"] }, web: { type: "http", url: "https://e.example/mcp" } } });
  const s = session();
  s.start();
  assert.deepEqual([...s.registered.keys()], ["db", "web"]);
  assert.equal(s.registered.get("db").cwd, repo);
  assert.deepEqual(s.notes, []);
});

test("an untrusted project registers nothing and says so once", () => {
  mcp({ mcpServers: { db: { command: "uvx" } } });
  const s = session(false);
  s.start();
  s.start();
  assert.equal(s.registered.size, 0);
  assert.equal(s.notes.length, 1);
  assert.match(s.notes[0]![0], /not trusted/u);
});

test("a server removed from the file is unregistered at the next session start", () => {
  mcp({ mcpServers: { a: { command: "x" }, b: { command: "y" } } });
  const s = session();
  s.start();
  mcp({ mcpServers: { a: { command: "x" } } });
  s.start();
  assert.deepEqual([...s.registered.keys()], ["a"]);
  assert.ok(s.calls.includes("unregister b"));
});

test("exclude in the project's mcp-json.json drops a server", () => {
  mcp({ mcpServers: { a: { command: "x" }, b: { command: "y" } } });
  const file = projectConfigFile(path.join(repo, "sub"), "mcp-json.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ exclude: ["b"] }));
  const s = session();
  s.start();
  assert.deepEqual([...s.registered.keys()], ["a"]);
});

test("enabled: false loads nothing", () => {
  mcp({ mcpServers: { a: { command: "x" } } });
  const file = projectConfigFile(path.join(repo, "sub"), "mcp-json.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ enabled: false }));
  const s = session();
  s.start();
  assert.equal(s.registered.size, 0);
});

test("invalid JSON registers nothing and warns; skipped entries are named", () => {
  mcp("{ nope");
  const bad = session();
  bad.start();
  assert.equal(bad.registered.size, 0);
  assert.match(bad.notes[0]![0], /not valid JSON/u);
  mcp({ mcpServers: { good: { command: "x" }, legacy: { type: "sse", url: "https://e.example/sse" } } });
  const mixed = session();
  mixed.start();
  assert.deepEqual([...mixed.registered.keys()], ["good"]);
  assert.match(mixed.notes[0]![0], /legacy \(SSE is not supported by Pi\)/u);
});
