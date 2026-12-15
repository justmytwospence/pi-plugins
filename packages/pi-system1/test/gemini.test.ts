import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, type Credential, type CredentialStore } from "@earendil-works/pi-ai";
import { createGeminiDecisionsProvider } from "../src/provider.js";
import { askSystem1 } from "../src/system1.js";

const URL_ = "https://generativelanguage.googleapis.com/v1beta/decisions";
const context = {
  state: { message: "cracked mug" },
  questions: {
    damaged: { type: "bool" as const, instructions: "Damaged?", criteria: { true: "Broken", false: "Fine" } },
    queue: { type: "choice" as const, instructions: "Queue?", criteria: { billing: "", replacements: "Damaged items" } },
    severity: { type: "score" as const, instructions: "Severity?", criteria: ["low", "mid", "high"] },
  },
};
const goodAnswers = {
  damaged: { type: "noul", noul: 0.997, confidence: 0.997 },
  queue: { type: "choice", choice: "replacements", probabilities: { billing: 0.004, replacements: 0.995 }, confidence: 0.995 },
  severity: { type: "score", score: 1.12, legend: { 0: "low" }, probabilities: { 0: 0.03, 1: 0.83, 2: 0.14 }, confidence: 0.73 },
};
const ok = (answers: unknown = goodAnswers, usage: unknown = { total_input_tokens: 100, total_output_tokens: 0, total_tokens: 100 }) =>
  new Response(JSON.stringify({ answers, usage }), { status: 200 });

function credentials(values: Record<string, Credential> = {}): CredentialStore {
  return {
    read: vi.fn(async (id) => values[id]),
    list: async () => Object.entries(values).map(([providerId, value]) => ({ providerId, type: value.type })),
    modify: async (id, fn) => { const r = await fn(values[id]); if (r) values[id] = r; return values[id]; },
    delete: async (id) => { delete values[id]; },
  };
}
async function runtime(env: Record<string, string> = { SYSTEM1_GEMINI_API_KEY: "fake-isolated" }) {
  const models = createModels({ credentials: credentials(), authContext: { env: async (n: string) => env[n], fileExists: async () => false } });
  const provider = (await createGeminiDecisionsProvider())!;
  expect(provider).toBeDefined();
  models.setProvider(provider);
  return { models, provider };
}
afterEach(() => { vi.restoreAllMocks(); });

describe("Gemini Decisions provider", () => {
  it("is isolated: own id, API-key only, no OAuth, no headers", async () => {
    const provider = (await createGeminiDecisionsProvider())!;
    expect(provider.id).toBe("system1-gemini");
    expect(provider.auth.oauth).toBeUndefined();
    expect(provider.auth.apiKey?.login).toBeTypeOf("function");
    expect(provider.headers).toBeUndefined();
    expect(provider.getModels()).toEqual([]);
    expect(provider.getAllModels!().map((m) => `${m.provider}/${m.id}/${m.api}`)).toEqual(["system1-gemini/gemini-decision-2/gemini-decisions"]);
  });

  it("sends the Decisions wire format with the isolated key and maps answers and usage", async () => {
    const { models } = await runtime();
    const fetch = vi.fn(async () => ok());
    const model = models.getModelOfType("classifier", "system1-gemini", "gemini-decision-2")!;
    const result = await models.classify(model, context, { fetch });
    expect(result.stopReason).toBe("stop");
    expect(result.answers.damaged).toEqual({ type: "bool", probability: 0.997 });
    expect(result.answers.severity).toEqual({ type: "score", score: 1.12, confidence: 0.73 });
    const choice = result.answers.queue as { probabilities: Record<string, number> };
    expect(Object.values(choice.probabilities).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    expect(result.usage).toMatchObject({ input: 100, output: 0, totalTokens: 100 });
    expect(result.usage!.cost.input).toBeCloseTo(0.00001, 10);
    const [url, init] = fetch.mock.calls[0] as unknown as [string | URL, RequestInit];
    expect(String(url)).toBe(URL_);
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("fake-isolated");
    expect(JSON.parse(init.body as string)).toEqual({
      model: "gemini-decision-2",
      input: JSON.stringify(context.state),
      questions: {
        damaged: { type: "noul", instructions: "Damaged?", criteria: { true_description: "Broken", false_description: "Fine" } },
        queue: { type: "choice", instructions: "Queue?", criteria: { billing: "", replacements: "Damaged items" } },
        severity: { type: "score", instructions: "Severity?", criteria: ["low", "mid", "high"] },
      },
    });
  });

  it("sends images as image blocks after the state text", async () => {
    const { models } = await runtime();
    const fetch = vi.fn(async () => ok({ damaged: goodAnswers.damaged }));
    const model = models.getModelOfType("classifier", "system1-gemini", "gemini-decision-2")!;
    await models.classify(model, { state: { a: 1 }, images: [{ type: "image", data: "QUJD", mimeType: "image/png" }], questions: { damaged: context.questions.damaged } }, { fetch });
    const body = JSON.parse((fetch.mock.calls[0] as unknown as [unknown, RequestInit])[1].body as string);
    expect(body.input).toEqual([{ type: "text", text: '{"a":1}' }, { type: "image", data: "QUJD", mime_type: "image/png" }]);
  });

  it("omits empty bool criteria", async () => {
    const { models } = await runtime();
    const fetch = vi.fn(async () => ok({ damaged: goodAnswers.damaged }));
    const model = models.getModelOfType("classifier", "system1-gemini", "gemini-decision-2")!;
    await models.classify(model, { state: {}, questions: { damaged: { type: "bool", instructions: "Q", criteria: { true: "", false: "" } } } }, { fetch });
    const body = JSON.parse((fetch.mock.calls[0] as unknown as [unknown, RequestInit])[1].body as string);
    expect(body.questions.damaged).toEqual({ type: "noul", instructions: "Q" });
  });

  it.each([
    [401, '{"error":{"code":401,"message":"API key not valid","status":"UNAUTHENTICATED"}}', /Gemini Decisions error \(401\): API key not valid/],
    [429, '{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}', /error \(429\).*quota/],
    [500, "<html>boom</html>", /Gemini Decisions error \(500\)/],
  ])("formats HTTP %i errors without retrying", async (status, text, pattern) => {
    const { models } = await runtime();
    const fetch = vi.fn(async () => new Response(text, { status, statusText: "Err" }));
    const model = models.getModelOfType("classifier", "system1-gemini", "gemini-decision-2")!;
    const result = await models.classify(model, context, { fetch, maxRetries: 4 });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(pattern);
    expect(result.errorMessage).not.toContain("fake-isolated");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing answer", { damaged: goodAnswers.damaged, queue: goodAnswers.queue }, /did not return an answer for severity/],
    ["wrong type", { ...goodAnswers, damaged: { type: "choice" } }, /did not return a yes\/no answer/],
    ["probabilities summing to 0.9", { ...goodAnswers, queue: { ...goodAnswers.queue, probabilities: { billing: 0.4, replacements: 0.5 } } }, /invalid probabilities/],
    ["unknown choice", { ...goodAnswers, queue: { ...goodAnswers.queue, choice: "other" } }, /did not return a choice answer/],
  ])("rejects %s but keeps billed usage", async (_name, answers, pattern) => {
    const { models } = await runtime();
    const fetch = vi.fn(async () => ok(answers));
    const model = models.getModelOfType("classifier", "system1-gemini", "gemini-decision-2")!;
    const result = await models.classify(model, context, { fetch });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(pattern);
    expect(result.usage?.totalTokens).toBe(100);
  });

  it("fails clearly without an isolated key and ignores GEMINI_API_KEY", async () => {
    const { models, provider } = await runtime({ GEMINI_API_KEY: "chat-key" });
    expect(await models.checkAuth?.("system1-gemini")).toBeUndefined();
    const fetch = vi.fn();
    const result = await provider.classify!(provider.getAllModels!()[0] as never, context, { fetch });
    expect(result.errorMessage).toContain("no API key");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { baseUrl: "https://proxy.invalid/v1beta" }, { baseUrl: "http://generativelanguage.googleapis.com/v1beta" },
    { baseUrl: "https://generativelanguage.googleapis.com.evil.invalid/v1beta" },
    { id: "gemini-decision-1" }, { api: "openai-decisions" }, { provider: "google" }, { type: "chat" },
  ])("rejects model/endpoint override %j without dispatch", async (override) => {
    const provider = (await createGeminiDecisionsProvider())!;
    const fetch = vi.fn();
    const result = await provider.classify!({ ...provider.getAllModels!()[0], ...override } as never, context, { apiKey: "fake", fetch });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("official Gemini API endpoint");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("classifies adapter errors into the waterfall's failure codes", async () => {
    const { models } = await runtime();
    const registry = {
      findOfType: (...a: unknown[]) => models.getModelOfType(a[0] as "classifier", a[1] as string, a[2] as string),
      classify: (model: never, ctx: never, options: never) => models.classify(model, ctx, options),
    };
    const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "s1-gem-"));
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      (await import("node:fs")).writeFileSync(dir + "/system1.json", JSON.stringify({ waterfall: ["gemini-decisions"] }));
      vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":{"message":"API key not valid"}}', { status: 401 })));
      const outcome = await askSystem1(registry, { enabled: true, provider: "typesafe", model: "jev-latest", timeoutMs: 5000 }, { a: 1 }, { q: context.questions.damaged });
      expect(outcome).toMatchObject({ ok: false, code: "exhausted" });
      expect((outcome as { attempts: { code?: string; backend: string }[] }).attempts[0]).toMatchObject({ backend: "gemini-decisions", code: "invalid_credentials" });
      vi.stubGlobal("fetch", vi.fn(async () => ok({ q: goodAnswers.damaged })));
      const second = await askSystem1(registry, { enabled: true, provider: "typesafe", model: "jev-latest", timeoutMs: 5000 }, { a: 1 }, { q: context.questions.damaged });
      expect(second).toMatchObject({ ok: false });
    } finally {
      vi.unstubAllGlobals();
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });
});
