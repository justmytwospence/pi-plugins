import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import modelWaterfall, { explicitModelArg, resolveRungs } from "../src/index.ts";
import { queryWaterfall, WATERFALL_CHANNEL } from "../src/waterfall-contract.ts";
import { dispatchProviderUsage, NEON_MODEL, parseGoogleModels, parseGoogleSummary } from "@justmytwospence/pi-subscription-usage";
import { DEFAULT_WATERFALL_ORDER } from "../src/decision.ts";
import { loadWaterfallConfig } from "../src/config.ts";

const now = () => Date.now();
const quota = (provider, used = 10) => ({ provider, source: "test OAuth", state: "ready", observedAt: now(),
  windows: ["5h", "week"].map(label => ({ label, used, observedAt: now(), reset: now() + 60_000 })) });
let claude, codex, google, googleUltra, museRead, reads, googleReads, sources, collectors, disposed, googleRead, googleCredential, policy;
vi.mock("../src/config.ts", () => ({ loadWaterfallConfig: vi.fn(() => structuredClone(policy)) }));
vi.mock("@justmytwospence/pi-subscription-usage", async importOriginal => ({
  ...await importOriginal(),
  readPiAnthropicUsage: async () => { reads++; return structuredClone(claude); },
  readCodexUsage: async () => structuredClone(codex),
  createProviderUsageCollector: () => { collectors++; return { refresh: async source => { googleReads++; sources.push(source); if (source.provider === "muse-code") return structuredClone(museRead); if (source.provider === "google-ai-ultra") return structuredClone(googleUltra); return googleRead ? googleRead(source) : structuredClone(google); }, dispose() { disposed++; } }; },
}));
const models = [
  { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages", reasoning: true, baseUrl: "https://api.anthropic.com" },
  { provider: "openai", id: "gpt-6.1-sol", api: "openai-responses" },
  { provider: "google", id: "antigravity-gemini-4-neon", api: "google", reasoning: true, baseUrl: "https://cloudcode-pa.googleapis.com" },
  { provider: "google-ai-ultra", id: "gemini-4-neon", api: "google-interactions", reasoning: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  { provider: "muse-code", id: "muse-wonder-1.0", api: "muse", baseUrl: "http://localhost" },
];
const fixtures = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.handlers.get("session_shutdown")(); });
const fixture = (available = structuredClone(models)) => {
  const handlers = new Map(), events = new Map(), commands = new Map(); 
  const pi = {
    on(name, fn) { handlers.set(name, fn); },
    events: { on(name, fn) { events.set(name, fn); }, emit(name, request) { events.get(name)?.(request); } },
    setModel: vi.fn(async () => true), registerCommand(name, command) { commands.set(name, command); },
    getThinkingLevel: vi.fn(() => "medium"),
  };
  modelWaterfall(pi);
  const output = [];
  const ctx = {
    modelRegistry: {
      getAll() { return available; },
      find(provider, id) { return available.find(m => m.provider === provider && m.id === id); },
      isUsingOAuth(model) { return model.provider !== "muse-code"; },
      getApiKeyForProvider: vi.fn(async p => p === "muse-code" ? "muse-code-local" : googleCredential),
    },
    cwd: "/synthetic-project", hasUI: true, model: available[0], isIdle: () => true,
    ui: { notify(...args) { output.push(args); } },
  };
  const f = { pi, ctx, handlers, commands, output, start: (reason = "startup") => handlers.get("session_start")({ reason }, ctx) };
  fixtures.push(f); return f;
};
const googleQuota = (variant = "gemini-4-neon-medium") => {
  const resetTime = new Date(now() + 60_000).toISOString();
  const summary = parseGoogleSummary({ groups: [{ buckets: ["gemini-5h", "gemini-weekly"].map(bucketId => ({ bucketId, remainingFraction: 0.99, resetTime })) }] }, now());
  const model = parseGoogleModels({ models: { [variant]: { quotaInfo: { remainingFraction: 0.99, resetTime } } } }, NEON_MODEL, now(), variant);
  return { ...summary, windows: [...summary.windows, ...model.windows] };
};

const googleUltraQuota = (used = 10.6) => ({ provider: "google-ai-ultra", source: "Google AI Ultra plan", state: "ready", observedAt: now(), windows: [{ label: "month", used, observedAt: now(), reset: now() + 60_000, scope: "shared", quotaId: "google-ai-ultra-monthly" }], detailsUrl: "https://ai.dev/connect" });
const codexQuota = (used = 10, access) => ({ provider: "openai-codex", source: "Codex", state: "ready", observedAt: now(), windows: [{ label: "week", used, observedAt: now(), reset: now() + 60_000 }], ...(access ? { access } : {}) });
const noUsage = () => ({ provider: "muse-code", source: "Muse", state: "unavailable", windows: [], reason: "Muse reported no usage yet in this window." });
beforeEach(() => { policy = { order: [...DEFAULT_WATERFALL_ORDER] }; loadWaterfallConfig.mockClear(); codex = codexQuota(); museRead = noUsage(); claude = quota("anthropic"); google = googleQuota(); googleUltra = googleUltraQuota(); reads = 0; googleReads = 0; sources = []; collectors = 0; disposed = 0; googleRead = undefined; googleCredential = "ya29.test"; });
describe("session-start waterfall", () => {
  const settle = async (f) => { f.start(); await vi.waitFor(() => assert.ok(f.output.length || f.pi.setModel.mock.calls.length || queryWaterfall(f.pi.events).physical)); await new Promise(r => setTimeout(r, 20)); };
  it("keeps the current model when Anthropic is under quota", async () => {
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.equal(queryWaterfall(f.pi.events).physical.provider, "anthropic");
  });
  it("silently starts on OpenAI and keeps skipped reasons available through /waterfall", async () => {
    claude = quota("anthropic", 100);
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].id, "gpt-6.1-sol");
    assert.deepEqual(f.output, []);
    const snapshot = queryWaterfall(f.pi.events);
    assert.equal(snapshot.physical.provider, "openai");
    assert.equal(snapshot.skipped[0].provider, "anthropic");
    await f.commands.get("waterfall").handler("", f.ctx);
    assert.match(f.output[0][0], /started on openai\/gpt-6\.1-sol/);
    assert.match(f.output[0][0], /anthropic:.*100% used/);
    assert.equal(f.output[0][1], "info");
  });
  it("skips OpenAI when both are over quota, or when Codex is blocked below 95%", async () => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    let f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].provider, "google");
    codex = codexQuota(10, { allowed: true, limitReached: true });
    f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].provider, "google");
  });
  it("falls through to explicitly opted-in muse-code when it has no usage yet", async () => {
    policy = { order: [...DEFAULT_WATERFALL_ORDER, "muse-code"] };
    claude = quota("anthropic", 100); codex = codexQuota(100); googleUltra = { provider: "google-ai-ultra", state: "unavailable", windows: [], reason: "x" };
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].provider, "muse-code");
  });
  it("warns and stays put when nothing qualifies", async () => {
    claude = quota("anthropic", 100); codex = codexQuota(100); googleUltra = { provider: "google-ai-ultra", state: "unavailable", windows: [], reason: "x" };
    museRead = { provider: "muse-code", state: "unavailable", windows: [], reason: "failed" };
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.match(f.output[0][0], /^Waterfall: no subscription under quota/);
    assert.equal(f.output[0][1], "warning");
  });
  it("does nothing for resume, fork, reload, headless sessions or an explicit model argument", async () => {
    claude = quota("anthropic", 100);
    for (const reason of ["resume", "fork", "reload"]) { const f = fixture(); f.start(reason); await new Promise(r => setTimeout(r, 30)); assert.equal(f.pi.setModel.mock.calls.length, 0, reason); }
    let f = fixture(); f.ctx.hasUI = false; f.start(); await new Promise(r => setTimeout(r, 30)); assert.equal(f.pi.setModel.mock.calls.length, 0);
    const argv = process.argv; process.argv = [...argv, "--model", "x"];
    try { f = fixture(); f.start(); await new Promise(r => setTimeout(r, 30)); assert.equal(f.pi.setModel.mock.calls.length, 0); }
    finally { process.argv = argv; }
  });
  it("does not switch after the user changed model or started a turn during the quota read", async () => {
    claude = quota("anthropic", 100);
    let f = fixture(); f.start(); f.ctx.model = models[2];
    await new Promise(r => setTimeout(r, 30));
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    f = fixture(); f.ctx.isIdle = () => false; f.start();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(f.pi.setModel.mock.calls.length, 0);
  });
  it("keeps the order and publishes rung states for the status surfaces", async () => {
    claude = quota("anthropic", 97);
    const f = fixture();
    assert.deepEqual(queryWaterfall(f.pi.events).order.map(r => r.provider), ["anthropic", "openai", "google-ai-ultra"]);
    f.start("resume");
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.deepEqual(queryWaterfall(f.pi.events).rungs.map(r => [r.provider, r.state]), [["anthropic", "exhausted"], ["openai", "available"], ["google-ai-ultra", "available"]]);
    f.pi.events.emit(WATERFALL_CHANNEL, { kind: "other" });
    f.handlers.get("session_shutdown")();
    assert.equal(queryWaterfall(f.pi.events).rungs, undefined);
    await f.commands.get("waterfall").handler("", f.ctx);
    assert.match(f.output.at(-1)[0], /no startup choice/);
  });
  it("makes zero default Muse credential/CLI requests even with installed healthy entitlement", async () => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    google.windows[2].used = 100;
    museRead = quota("muse-code", 0);
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.equal(sources.some(source => source.provider === "muse-code"), false);
    assert.equal(f.ctx.modelRegistry.getApiKeyForProvider.mock.calls.some(([provider]) => provider === "muse-code"), false);
    assert.match(f.output[0][0], /no subscription under quota/);
    assert.match(f.output[0][0], /Neon medium.*95% waterfall threshold/);
  });
  it("keeps direct opted-in Muse verification and allowance behavior", async () => {
    policy = { order: ["muse-code"] };
    museRead = quota("muse-code", 10);
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].provider, "muse-code");
    assert.equal(sources.every(source => source.provider === "muse-code"), true);
    assert.deepEqual(queryWaterfall(f.pi.events).order.map(r => r.provider), ["muse-code"]);
  });
  it("rejects unverified opted-in Muse credentials without CLI requests", async () => {
    policy = { order: ["muse-code"] };
    const f = fixture(); f.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("not-the-bridge");
    await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0); assert.equal(sources.length, 0);
    assert.match(f.output[0][0], /signed-in Muse CLI/);
  });
  it("preserves manually selected and resumed Muse sessions", async () => {
    const f = fixture(); f.ctx.model = models[4]; f.start("resume");
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.equal(sources.some(source => source.provider === "muse-code"), false);
  });
  it.each([0, 1, 2])("skips Google when binding window %s reaches threshold with other scopes healthy", async index => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 95); codex = codexQuota(95); google.windows[index].used = 95;
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    const rung = queryWaterfall(f.pi.events).rungs.at(-1);
    assert.equal(rung.state, "exhausted");
    assert.deepEqual(rung.blockingQuota, { scope: google.windows[index].scope, label: google.windows[index].label });
    assert.match(rung.reason, /95% used \(95% waterfall threshold\)/);
    assert.equal(rung.resetAt, google.windows[index].reset);
  });
  it("skips exhausted exact Neon high despite healthy shared and weekly quota", async () => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    google = googleQuota("gemini-4-neon-high"); google.windows[2].used = 100;
    const f = fixture(); f.pi.getThinkingLevel.mockReturnValue("high"); await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.match(f.output[0][0], /Neon high allowance is 100% used \(95% waterfall threshold\)/);
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.deepEqual(queryWaterfall(f.pi.events).rungs.at(-1).blockingQuota, { scope: "variant", label: "Neon high" });
  });
  it("publishes the first binding scope and latest exhausted reset, not provider rejection", async () => {
    policy = { order: ["anthropic", "openai", "google"] };
    google.windows[1].used = 96; google.windows[1].reset = now() + 90_000;
    google.windows[2].used = 100; google.windows[2].reset = now() + 180_000;
    const f = fixture(); f.start("resume");
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    const rung = queryWaterfall(f.pi.events).rungs.at(-1);
    assert.deepEqual(rung.blockingQuota, { scope: "shared", label: "Gemini weekly" });
    assert.equal(rung.resetAt, google.windows[2].reset);
    assert.doesNotMatch(rung.reason, /reject|outage/);
  });
  it.each([[0, "Shared Gemini 5h"], [1, "Shared Gemini weekly"], [2, "Neon medium"]])("reports missing Google scope %s (%s) precisely without substituting another Google model", async (index, label) => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    google.windows.splice(index, 1);
    const available = [...structuredClone(models), { ...models[2], id: "antigravity-gemini-flash" }];
    const f = fixture(available); await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.match(f.output[0][0], new RegExp(label + " quota is unknown"));
    assert.equal(sources.every(source => source.model === NEON_MODEL), true);
  });
  it("selects exact Neon when the plan has shared Gemini and variant windows", async () => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100, { allowed: false, limitReached: true });
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].id, NEON_MODEL);
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.deepEqual(queryWaterfall(f.pi.events).rungs.map(r => [r.provider, r.state]), [["anthropic", "exhausted"], ["openai", "exhausted"], ["google", "available"]]);
  });
  it("selects exact Neon only when all three scopes qualify, regardless of labels", async () => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    google.windows.forEach(w => { w.label = "renamed display label"; w.used = 94.99; });
    const f = fixture(); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].id, NEON_MODEL);
    assert.equal(queryWaterfall(f.pi.events).physical.quotaVariant, "gemini-4-neon-medium");
  });
  it.each(["low", "medium", "high"])("checks the exact physical mapped Neon %s variant", async mapped => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    const variant = `gemini-4-neon-${mapped}`;
    google = googleQuota(variant);
    const f = fixture(); f.ctx.modelRegistry.find("google", NEON_MODEL).thinkingLevelMap = { medium: mapped };
    await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].id, NEON_MODEL);
    assert.equal(sources.every(source => source.variant === variant), true);
    assert.equal(queryWaterfall(f.pi.events).physical.thinkingLevel, "medium");
    assert.equal(queryWaterfall(f.pi.events).physical.quotaVariant, variant);
  });
  it("clamps thinking before mapping and rejects another variant's reading", async () => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    const f = fixture(); f.pi.getThinkingLevel.mockReturnValue("xhigh");
    google = googleQuota("gemini-4-neon-high");
    await settle(f);
    assert.equal(queryWaterfall(f.pi.events).physical.thinkingLevel, "high");
    assert.equal(sources.every(source => source.variant === "gemini-4-neon-high"), true);
    const mismatch = fixture(); mismatch.pi.getThinkingLevel.mockReturnValue("high");
    google = googleQuota("gemini-4-neon-medium");
    await settle(mismatch);
    assert.equal(mismatch.pi.setModel.mock.calls.length, 0);
    assert.match(mismatch.output[0][0], /Neon high quota is unknown/);
  });
  it.each(["non-reasoning", "unknown-map", "null-map"])("rejects an unverifiable %s Neon model before quota reads", async problem => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    const f = fixture(); const model = f.ctx.modelRegistry.find("google", NEON_MODEL);
    if (problem === "non-reasoning") model.reasoning = false;
    if (problem === "unknown-map") model.thinkingLevelMap = { medium: "unknown" };
    if (problem === "null-map") model.thinkingLevelMap = Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(level => [level, null]));
    await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0); assert.equal(sources.length, 0);
    assert.match(f.output[0][0], /Neon reasoning variant cannot be verified/);
  });
  it.each(["account", "model", "map", "thinking"])("rejects a Google %s change during in-flight quota reads", async changed => {
    policy = { order: ["anthropic", "openai", "google"] };
    claude = quota("anthropic", 100); codex = codexQuota(100);
    const gates = [];
    googleRead = () => new Promise(resolve => { gates.push(resolve); });
    const f = fixture(); f.start();
    await vi.waitFor(() => assert.equal(gates.length, 2));
    if (changed === "account") googleCredential = "ya29.new_synthetic_account";
    if (changed === "model") f.ctx.modelRegistry.find("google", NEON_MODEL).api = "pi-virtual";
    if (changed === "map") f.ctx.modelRegistry.find("google", NEON_MODEL).thinkingLevelMap = { medium: "high" };
    if (changed === "thinking") f.pi.getThinkingLevel.mockReturnValue("high");
    gates.forEach(resolve => resolve(googleQuota()));
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.equal(queryWaterfall(f.pi.events).rungs.at(-1).state, "unknown");
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    if (changed !== "thinking") assert.match(f.output[0][0], /changed during the quota read/);
  });
  it.each(["stale", "reset-due", "invalid"])("publishes unknown without reset claims for %s Neon readings", async failure => {
    policy = { order: ["anthropic", "openai", "google"] };
    google.windows[2].used = 100;
    if (failure === "stale") google.observedAt = now() - 600_000;
    if (failure === "reset-due") google.windows[2].reset = now();
    if (failure === "invalid") google.windows[2].used = undefined;
    const f = fixture(); f.start("resume");
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    const rung = queryWaterfall(f.pi.events).rungs.at(-1);
    assert.equal(rung.state, "unknown"); assert.equal(rung.resetAt, undefined); assert.equal(rung.blockingQuota, undefined);
  });
  it("performs no checks or selection for valid empty policy and reports disabled", async () => {
    policy = { order: [] };
    const f = fixture(); f.start(); f.handlers.get("agent_settled")({}, f.ctx);
    await f.commands.get("waterfall").handler("", f.ctx);
    assert.equal(f.output.at(-1)[0], "Waterfall: automatic selection disabled.");
    assert.equal(reads, 0); assert.equal(googleReads, 0); assert.equal(f.ctx.modelRegistry.getApiKeyForProvider.mock.calls.length, 0);
    assert.equal(f.pi.setModel.mock.calls.length, 0); assert.deepEqual(queryWaterfall(f.pi.events).order, []);
  });
  it("warns once on invalid config, checks nothing and reports its path/field on demand", async () => {
    policy = { order: [], error: "/synthetic-project/.pi/model-waterfall.json: order contains duplicate provider IDs." };
    const f = fixture(); f.start(); f.handlers.get("agent_settled")({}, f.ctx);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(f.output.length, 1); assert.equal(f.output[0][1], "warning");
    assert.equal(reads, 0); assert.equal(googleReads, 0); assert.equal(f.pi.setModel.mock.calls.length, 0);
    await f.commands.get("waterfall").handler("", f.ctx);
    assert.equal(f.output.at(-1)[0], `Waterfall: ${policy.error}`);
  });
  it("freezes session policy and reloads it only for a new/reloaded session", async () => {
    policy = { order: [] };
    const f = fixture(); f.start();
    assert.equal(loadWaterfallConfig.mock.calls[0][0], f.ctx.cwd);
    assert.equal(typeof loadWaterfallConfig.mock.calls[0][1], "string");
    policy = { order: ["muse-code"] };
    f.handlers.get("agent_settled")({}, f.ctx);
    assert.deepEqual(queryWaterfall(f.pi.events).order, []); assert.equal(sources.length, 0);
    f.start("reload");
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.deepEqual(queryWaterfall(f.pi.events).order.map(r => r.provider), ["muse-code"]);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
  });
  it("selects google-ai-ultra when its pooled monthly allowance is under threshold, and skips when exhausted", async () => {
    policy = { order: ["google-ai-ultra"] };
    googleUltra = googleUltraQuota(10.6);
    let f = fixture();
    await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].provider, "google-ai-ultra");
    assert.equal(f.pi.setModel.mock.calls[0][0].id, "gemini-4-neon");
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.deepEqual(queryWaterfall(f.pi.events).rungs[0], { provider: "google-ai-ultra", model: "gemini-4-neon", state: "available", tightest: { label: "month", used: 10.6 } });
    googleUltra = googleUltraQuota(96);
    f = fixture();
    f.start("resume");
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.equal(queryWaterfall(f.pi.events).rungs[0].state, "exhausted");
    assert.equal(f.pi.setModel.mock.calls.length, 0);
  });
  it("recreates the quota collector after a session replacement", () => {
    const f = fixture();
    assert.equal(collectors, 1);
    f.handlers.get("session_shutdown")(); f.handlers.get("session_start")({ reason: "resume" }, f.ctx);
    assert.equal(collectors, 2); assert.equal(disposed, 2);
  });
  it("recognizes an explicit model argument", () => {
    for (const arg of ["--model", "-m", "--model=x", "--provider", "--provider=y"]) assert.equal(explicitModelArg(["node", "pi", arg]), true, arg);
    assert.equal(explicitModelArg(["node", "pi"]), false);
  });
});

describe("hybrid waterfall rung", () => {
  const hybridModels = () => [...structuredClone(models),
    { provider: "openai", id: "gpt-6.3-astra", api: "openai-responses" },
    { provider: "anthropic", id: "claude-sonnet-5-5", api: "anthropic-messages", reasoning: true, baseUrl: "https://api.anthropic.com" }];
  const members = [
    { route: "openai", family: "astra", tiers: ["premium"] },
    { route: "anthropic", family: "opus", tiers: ["strong"] },
    { route: "anthropic", family: "sonnet", tiers: ["balanced", "fast"] },
  ];
  let dir, previous;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "waterfall-hybrid-")); previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = dir; });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  const families = (hybrid = {}) => writeFileSync(join(dir, "model-families.json"), JSON.stringify({ version: 1, hybrids: [{ id: "astra-opus", name: "Astra-Opus", members, ...hybrid }] }));
  const settle = async (f) => { f.start(); await vi.waitFor(() => assert.ok(f.output.length || f.pi.setModel.mock.calls.length || queryWaterfall(f.pi.events).physical)); await new Promise(r => setTimeout(r, 20)); };

  it("starts on the hybrid's top model when every provider has quota", async () => {
    families(); policy = { order: ["hybrid:astra-opus", "openai"] };
    const f = fixture(hybridModels()); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].id, "gpt-6.3-astra");
    const snapshot = queryWaterfall(f.pi.events);
    assert.equal(snapshot.physical.id, "gpt-6.3-astra");
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    const [hybrid] = queryWaterfall(f.pi.events).rungs;
    assert.equal(hybrid.provider, "hybrid:astra-opus");
    assert.equal(hybrid.state, "available");
    assert.deepEqual(hybrid.members.map(m => `${m.provider}/${m.model}:${m.state}`), ["openai/gpt-6.3-astra:available", "anthropic/claude-opus-5-5:available"]);
    assert.deepEqual(queryWaterfall(f.pi.events).order[0], { provider: "hybrid:astra-opus", model: "gpt-6.3-astra" });
  });
  it("is exhausted when either provider is, and the next rung is chosen", async () => {
    families(); policy = { order: ["hybrid:astra-opus", "openai"] };
    claude = quota("anthropic", 97);
    let f = fixture(hybridModels()); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].id, "gpt-6.1-sol");
    assert.equal(queryWaterfall(f.pi.events).skipped[0].provider, "hybrid:astra-opus");
    assert.match(queryWaterfall(f.pi.events).skipped[0].reason, /^anthropic: .*97% used/);
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    const [hybrid] = queryWaterfall(f.pi.events).rungs;
    assert.equal(hybrid.state, "exhausted");
    claude = quota("anthropic", 10); codex = codexQuota(100);
    f = fixture(hybridModels()); policy = { order: ["hybrid:astra-opus", "anthropic"] }; await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.equal(queryWaterfall(f.pi.events).physical.provider, "anthropic");
    assert.match(queryWaterfall(f.pi.events).skipped[0].reason, /^openai: .*100% used/);
  });
  it("yields at 80% on either provider, leaving that provider's own rung and members available", async () => {
    families(); policy = { order: ["hybrid:astra-opus", "anthropic", "openai"] };
    claude = quota("anthropic", 85);
    const f = fixture(hybridModels()); await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.equal(queryWaterfall(f.pi.events).physical.provider, "anthropic");
    assert.match(queryWaterfall(f.pi.events).skipped[0].reason, /^anthropic: .*85% used \(80% hybrid threshold\)/);
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    const [hybrid, anthropic] = queryWaterfall(f.pi.events).rungs;
    assert.equal(hybrid.state, "exhausted");
    assert.deepEqual(hybrid.members.map(m => m.state), ["available", "available"]);
    assert.equal(anthropic.state, "available");
  });
  it("is unknown, and skipped, when the hybrid is missing or switched off", async () => {
    policy = { order: ["hybrid:astra-opus", "openai"] };
    let f = fixture(hybridModels()); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].id, "gpt-6.1-sol");
    assert.match(queryWaterfall(f.pi.events).skipped[0].reason, /not defined or switched off/);
    families({ enabled: false });
    f = fixture(hybridModels()); await settle(f);
    assert.match(queryWaterfall(f.pi.events).skipped[0].reason, /not defined or switched off/);
    await vi.waitFor(() => assert.ok(queryWaterfall(f.pi.events).rungs));
    assert.equal(queryWaterfall(f.pi.events).rungs[0].state, "unknown");
  });
  it("binds only the gate model's own family window on Anthropic", async () => {
    families(); policy = { order: ["hybrid:astra-opus"] };
    const windows = (...extra) => [...["5h", "week"].map(label => ({ label, used: 10, observedAt: now(), reset: now() + 60_000 })), ...extra.map(label => ({ label, used: 99, observedAt: now(), reset: now() + 60_000 }))];
    claude = { ...quota("anthropic"), windows: windows("Fable") };
    let f = fixture(hybridModels()); await settle(f);
    assert.equal(f.pi.setModel.mock.calls[0][0].id, "gpt-6.3-astra");
    claude = { ...quota("anthropic"), windows: windows("Opus") };
    f = fixture(hybridModels()); await settle(f);
    assert.equal(f.pi.setModel.mock.calls.length, 0);
    assert.match(f.output[0][0], /no subscription under quota/);
  });
});

describe("resolveRungs", () => {
  it("advances a provider rung to the newest registered generation of its family", () => {
    const registry = { getAll: () => [
      { provider: "anthropic", id: "claude-opus-5-5" }, { provider: "anthropic", id: "claude-opus-5-6" },
      { provider: "anthropic", id: "claude-sonnet-5-7" }, { provider: "openai", id: "gpt-6.2-sol" },
      { provider: "openai", id: "gpt-6.9-sol", api: "pi-virtual" },
    ] };
    const rungs = resolveRungs(["anthropic", "openai", "google-ai-ultra"], registry);
    assert.deepEqual(rungs.map(r => `${r.provider}/${r.id}`), ["anthropic/claude-opus-5-6", "openai/gpt-6.2-sol", "google-ai-ultra/gemini-4-neon"]);
    assert.deepEqual(rungs[0].gates, [{ provider: "anthropic", id: "claude-opus-5-6" }]);
    assert.deepEqual(resolveRungs(["anthropic"], undefined).map(r => r.id), ["claude-opus-5-5"]);
  });
});
