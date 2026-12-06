import assert from "node:assert/strict";
import test from "node:test";
import { translateMcpJson } from "../src/translate.ts";

const ROOT = "/repo";

test("keeps Pi's fields, drops others, and defaults a stdio server's cwd to the repository root", () => {
  const { servers, skipped } = translateMcpJson({ mcpServers: {
    db: { type: "stdio", command: "uvx", args: ["x"], env: { A: "1" }, alwaysAllow: ["q"], disabled: false, description: "d", exposure: "codemode" },
    web: { type: "http", url: "https://e.example/mcp", headers: { H: "v" }, oauth: { scope: "s" }, toolExposure: { "*": "hidden" } },
  } }, ROOT, {});
  assert.deepEqual(skipped, []);
  assert.deepEqual(servers.db, { type: "stdio", command: "uvx", args: ["x"], env: { A: "1" }, description: "d", exposure: "codemode", cwd: ROOT });
  assert.deepEqual(servers.web, { type: "http", url: "https://e.example/mcp", headers: { H: "v" }, oauth: { scope: "s" }, toolExposure: { "*": "hidden" } });
});

test("a relative cwd resolves against the repository root", () => {
  const { servers } = translateMcpJson({ mcpServers: { a: { command: "x", cwd: "tools/a" } } }, ROOT, {});
  assert.equal(servers.a?.cwd, "/repo/tools/a");
});

test("expands ${VAR} and ${VAR:-default} in command, args, url, env and headers", () => {
  const env = { TOKEN: "t", HOST: "h.example" };
  const { servers, skipped } = translateMcpJson({ mcpServers: {
    a: { command: "${BIN:-run}", args: ["--host=${HOST}", "${NOPE:-fallback}"], env: { K: "${TOKEN}" } },
    b: { url: "https://${HOST}/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
  } }, ROOT, env);
  assert.deepEqual(skipped, []);
  assert.equal(servers.a?.command, "run");
  assert.deepEqual(servers.a?.args, ["--host=h.example", "fallback"]);
  assert.deepEqual(servers.a?.env, { K: "t" });
  assert.equal(servers.b?.url, "https://h.example/mcp");
  assert.deepEqual(servers.b?.headers, { Authorization: "Bearer t" });
});

test("skips what Pi cannot use, with the reason", () => {
  const { servers, skipped } = translateMcpJson({ mcpServers: {
    "bad name": { command: "x" },
    legacy: { type: "sse", url: "https://e.example/sse" },
    odd: { type: "websocket", url: "ws://x" },
    empty: { description: "nothing to run" },
    num: 7,
    missing: { command: "x", env: { K: "${UNSET_VAR}" } },
    shell: { url: "https://e.example", headers: { Authorization: "!echo Bearer x" } },
    good: { command: "ok" },
  } }, ROOT, {});
  assert.deepEqual(Object.keys(servers), ["good"]);
  assert.deepEqual(skipped, [
    { name: "bad name", reason: "invalid name (Pi allows letters, digits, _ and -)" },
    { name: "legacy", reason: "SSE is not supported by Pi" },
    { name: "odd", reason: 'unsupported type "websocket"' },
    { name: "empty", reason: "needs a command or url" },
    { name: "num", reason: "not an object" },
    { name: "missing", reason: "environment variable UNSET_VAR is not set" },
    { name: "shell", reason: "a value starting with ! would run as a command in Pi" },
  ]);
});

test("a file without an mcpServers object loads nothing and says so", () => {
  for (const json of [null, [], {}, { mcpServers: [] }, { mcpServers: "x" }]) {
    assert.deepEqual(translateMcpJson(json, ROOT, {}), { servers: {}, skipped: [{ name: "*", reason: "mcpServers must be an object" }] });
  }
});
