import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { devicePrompt } from "../src/remote.ts";
import mcpDeviceLogin from "../src/index.ts";

initTheme("dark", false);
const AS = "https://auth.example.com";
const MCP = "https://komodo.mcp.example.com/mcp";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

/** `/mcp-code` in a PiFi terminal session: a real flow against a fake authorization server. */
function harness({ approve, answer, verificationUri = `${AS}/v`, hold }) {
  const agentDir = mkdtempSync(join(tmpdir(), "mcp-remote-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { komodo: { url: MCP, oauth: { clientId: "c" } } } }));
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("oauth-protected-resource")) return json({ resource: MCP, authorization_servers: [AS] });
    if (u.includes("oauth-authorization-server")) return json({ issuer: AS, token_endpoint: `${AS}/token`, device_authorization_endpoint: `${AS}/device` });
    if (u === `${AS}/device`) {
      await hold;
      return json({ device_code: "secret-device", user_code: "ABCD", verification_uri: verificationUri, expires_in: 60, interval: 1 });
    }
    return approve() ? json({ access_token: "secret-token", token_type: "Bearer" }) : json({ error: "authorization_pending" }, 400);
  };
  const dialogs = [];
  let command;
  const said = [];
  // How many client dialogs existed when each terminal screen opened.
  const declared = [];
  mcpDeviceLogin({
    registerCommand: (_name, spec) => { command = spec; },
    getMcpServers: () => [],
    events: { emit: (channel, request) => {
      if (channel !== "pifi.remote-ui.v1") return;
      request.ui = { present: (dialog, opts) => {
        dialogs.push({ dialog, opts });
        return answer(dialog, opts);
      } };
    } },
  });
  const theme = { fg: (_c, s) => s, bold: (s) => s };
  const keys = { matches: () => false };
  const ctx = {
    cwd: agentDir,
    isProjectTrusted: () => false,
    isIdle: () => true,
    reload: async () => { said.push("reload"); },
    ui: {
      notify: (message) => said.push(message),
      custom: (factory) => new Promise((resolve) => {
        declared.push(dialogs.length);
        factory({ requestRender() {} }, theme, keys, resolve);
      }),
    },
  };
  return { run: (args) => command.handler(args, ctx), dialogs, said, declared, auth: join(agentDir, "mcp-auth.json") };
}

async function until(probe) {
  for (let i = 0; i < 200; i++) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("timed out");
}

test("a client sees only the title and Cancel; the code is read on demand and polling signs in", async () => {
  let approved = false;
  let read;
  let release;
  const h = harness({
    approve: () => approved,
    hold: new Promise((resolve) => { release = resolve; }),
    answer: (_dialog, opts) => {
      read = opts.getDevicePrompt;
      return new Promise((resolve) => opts.signal.addEventListener("abort", () => resolve({ kind: "cancel" })));
    },
  });
  const run = h.run("komodo");
  // Declared before the terminal screen, so before the server has sent a code.
  await until(() => h.declared.length);
  assert.deepEqual(h.declared, [1]);
  assert.equal(read(), null);
  release();
  const prompt = await until(read);
  assert.equal(prompt.userCode, "ABCD");
  assert.equal(prompt.verificationUri, `${AS}/v`);
  assert.ok(Date.parse(prompt.expiresAt) > Date.now());
  approved = true;
  await run;
  assert.equal(h.dialogs.length, 1);
  const [{ dialog, opts }] = h.dialogs;
  assert.equal(dialog.devicePrompt, true);
  assert.equal(dialog.title, "Sign in to komodo");
  assert.doesNotMatch(JSON.stringify(dialog), /ABCD|auth\.example|secret/);
  assert.equal(opts.signal.reason, "pi");
  assert.equal(read(), null);
  assert.match(readFileSync(h.auth, "utf-8"), /secret-token/);
  assert.ok(h.said.includes("reload"));
  assert.doesNotMatch(h.said.join("\n"), /ABCD|secret/);
});

test("a link that may not be shown leaves a terminal-only dialog that still cancels", async () => {
  let cancel;
  const h = harness({
    approve: () => false,
    verificationUri: "https://evil.test/v",
    answer: (_dialog, opts) => new Promise((resolve) => {
      cancel = () => resolve({ kind: "cancel" });
      opts.signal.addEventListener("abort", () => resolve({ kind: "cancel" }));
    }),
  });
  const run = h.run("komodo");
  await until(() => h.dialogs.length === 2);
  const [first, second] = h.dialogs;
  assert.equal(first.opts.signal.reason, "pi");
  assert.equal(second.dialog.devicePrompt, undefined);
  assert.equal(second.dialog.title, "Sign in to komodo from the terminal");
  assert.equal(second.opts.getDevicePrompt(), null);
  cancel();
  await run;
  assert.equal(existsSync(h.auth), false);
});

test("a client cancel stops polling, closes the terminal screen and writes no tokens", async () => {
  const h = harness({ approve: () => false, answer: async () => ({ kind: "action", actionId: "cancel" }) });
  await h.run("komodo");
  assert.equal(h.dialogs.length, 1);
  assert.equal(existsSync(h.auth), false);
  assert.deepEqual(h.said, []);
});

test("a client chooses the server from the menu", async () => {
  const h = harness({
    approve: () => false,
    answer: async (dialog) => {
      if (dialog.devicePrompt) return { kind: "cancel" };
      assert.deepEqual(dialog.presentation.fields[0].options, [{ value: "0", label: "komodo (not signed in)" }]);
      return { kind: "form", values: { server: "0" } };
    },
  });
  await h.run("");
  assert.equal(h.dialogs.length, 2);
  assert.deepEqual(h.declared, [1]);
});

test("only an HTTPS link on the provider's domain, without credentials, is offered", () => {
  const at = Date.now() + 1000;
  const offered = (uri, issuer = AS) => devicePrompt({ userCode: "X", verificationUri: uri }, issuer, at) !== undefined;
  assert.equal(offered(`${AS}/v`), true);
  assert.equal(offered("https://example.com/device", "https://accounts.example.com"), true);
  assert.equal(offered("http://auth.example.com/v"), false);
  assert.equal(offered("https://user:pw@auth.example.com/v"), false);
  assert.equal(offered("https://evil.test/v"), false);
  assert.equal(offered("https://com/v"), false);
});
