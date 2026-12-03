import { describe, expect, test, vi } from "vitest";

import type { CacheView, ModelInfo } from "../src/clock.ts";
import { DEFAULT_SETTINGS } from "../src/core.ts";
import { IdleWarmer, replayPayload } from "../src/warmer.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");
const MIN = 60_000;
const price = { input: 4, cacheRead: 0.2, cacheWrite: 5 };
const info: ModelInfo = { provider: "anthropic", id: "claude-opus-5-5", ttlMs: 60 * MIN, price };

const view = (idleMin: number, tokens = 600_000, lastAtMin = idleMin): CacheView => ({
  last: { at: NOW - lastAtMin * MIN, realAt: NOW - idleMin * MIN, tokens, provider: "anthropic", model: "claude-opus-5-5" },
  remainingMs: 1,
  ttlMs: 60 * MIN,
});

describe("replayPayload", () => {
  const captured = {
    model: "m", system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], tools: [{ name: "t" }],
    messages: [{ role: "user", content: "hi" }], max_tokens: 32_000, stream: true,
  };
  test("keeps the session's request and takes the cap from the generated one", () => {
    const before = structuredClone(captured);
    const r = replayPayload("anthropic-messages", captured, { model: "m", max_tokens: 1, stream: true });
    expect(r).toEqual({ ok: true, payload: { ...before, max_tokens: 1 } });
    expect(captured).toEqual(before);
  });
  test("budget thinking is refused, adaptive accepted", () => {
    expect(replayPayload("anthropic-messages", { ...captured, thinking: { type: "enabled", budget_tokens: 1024 } }, { max_tokens: 1 }).ok).toBe(false);
    expect(replayPayload("anthropic-messages", { ...captured, thinking: { type: "adaptive" } }, { max_tokens: 1 }).ok).toBe(true);
  });
  test("responses take max_output_tokens and refuse chaining", () => {
    const base = { model: "m", input: [{ role: "user" }], max_output_tokens: 9000 };
    expect(replayPayload("openai-responses", base, { model: "m", max_output_tokens: 16, stream: true })).toEqual({ ok: true, payload: { ...base, max_output_tokens: 16, stream: true } });
    expect(replayPayload("openai-responses", { ...base, previous_response_id: "r" }, { max_output_tokens: 16 }).ok).toBe(false);
  });
  test("chat completions copy the cap and stream options", () => {
    const r = replayPayload("openai-completions", { model: "m", messages: [], stream: true, stream_options: { a: 1 }, max_completion_tokens: 5 }, { model: "m", max_completion_tokens: 1, stream: true });
    expect(r).toEqual({ ok: true, payload: { model: "m", messages: [], stream: true, max_completion_tokens: 1 } });
  });
  test("a model mismatch and an unsupported API are refused", () => {
    expect(replayPayload("anthropic-messages", { model: "a" }, { model: "b" }).ok).toBe(false);
    expect(replayPayload("openai-codex-responses", { model: "a" }, { model: "a" }).ok).toBe(false);
  });
});

function warmer(mode: "off" | "streaming" | "idle" = "idle") {
  const appended: unknown[] = [];
  const warmed: number[] = [];
  const w = new IdleWarmer({ append: (r) => appended.push(r), warmed: (c) => warmed.push(c), piMode: () => mode });
  return { w, appended, warmed };
}
const capture = (w: IdleWarmer, idleMin: number) => w.capture("anthropic-messages", "anthropic", "claude-opus-5-5", { model: "claude-opus-5-5", messages: [{ role: "user", content: "x" }], max_tokens: 32_000, stream: true });

describe("state", () => {
  test("off when disabled or when Pi's warming is not idle", () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    try {
      const a = warmer();
      capture(a.w, 1);
      expect(a.w.state(view(1), info, { ...DEFAULT_SETTINGS, warm: { ...DEFAULT_SETTINGS.warm, enabled: false } }, false).kind).toBe("off");
      expect(warmer("streaming").w.state(view(1), info, DEFAULT_SETTINGS, false).kind).toBe("off");
    } finally { vi.useRealTimers(); }
  });

  test("pi while running or in the first 30 minutes; planned for the 1h tier", () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    try {
      const { w } = warmer();
      capture(w, 1);
      expect(w.state(view(1), info, DEFAULT_SETTINGS, true).kind).toBe("pi");
      expect(w.state(view(1), { ...info, ttlMs: 5 * MIN }, DEFAULT_SETTINGS, false).kind).toBe("pi");
      const s = w.state(view(1), info, DEFAULT_SETTINGS, false);
      expect(s).toMatchObject({ kind: "planned", at: NOW - MIN + 3_240_000, ttlMs: 60 * MIN });
    } finally { vi.useRealTimers(); }
  });

  test("stopped without a capture, past the hazard, and for an estimated lifetime off", () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    try {
      const { w } = warmer();
      expect(w.state(view(1), info, DEFAULT_SETTINGS, false).kind).toBe("stopped");
      capture(w, 160);
      expect(w.state(view(160, 600_000, 52), info, DEFAULT_SETTINGS, false)).toMatchObject({ kind: "stopped" });
      expect(w.state(view(1), { ...info, likely: true }, DEFAULT_SETTINGS, false).kind).toBe("off");
    } finally { vi.useRealTimers(); }
  });
});

describe("tick", () => {
  const reply = { stopReason: "stop", usage: { input: 2, output: 1, cacheRead: 600_000, cacheWrite: 0, cost: { total: 0.12 } } };
  function ctx(complete: (...args: any[]) => Promise<unknown>) {
    return { modelRegistry: { find: () => ({ id: "m" }), complete }, sessionManager: { getSessionId: () => "s1" } } as any;
  }
  const setup = async (r: unknown = reply) => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const calls: any[] = [];
    const c = ctx(async (_m, _c, options) => {
      const payload = options.onPayload({ model: "claude-opus-5-5", max_tokens: 1, stream: true });
      calls.push({ options, payload });
      return r;
    });
    const t = warmer();
    capture(t.w, 1);
    return { ...t, c, calls };
  };

  test("sends one refresh at the planned time and records it", async () => {
    const { w, appended, warmed, c, calls } = await setup();
    try {
      const v = view(1);
      w.tick(c, v, info, DEFAULT_SETTINGS, false);
      expect(calls).toHaveLength(0);
      vi.setSystemTime(NOW - MIN + 3_240_000);
      w.tick(c, v, info, DEFAULT_SETTINGS, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].options).toMatchObject({ maxTokens: 1, maxRetries: 0, sessionId: "s1" });
      expect(calls[0].payload).toEqual({ model: "claude-opus-5-5", messages: [{ role: "user", content: "x" }], max_tokens: 1, stream: true });
      expect(appended).toEqual([{ at: NOW - MIN + 3_240_000, provider: "anthropic", model: "claude-opus-5-5", usage: { input: 2, output: 1, cacheRead: 600_000, cacheWrite: 0, cost: { total: 0.12 } } }]);
      expect(warmed).toEqual([0.12]);
    } finally { vi.useRealTimers(); }
  });

  test("a failed refresh stops warming for that request", async () => {
    const { w, appended, c, calls } = await setup({ stopReason: "error", errorMessage: "boom" });
    try {
      const v = view(1);
      vi.setSystemTime(NOW - MIN + 3_240_000);
      w.tick(c, v, info, DEFAULT_SETTINGS, false);
      await vi.advanceTimersByTimeAsync(0);
      w.tick(c, v, info, DEFAULT_SETTINGS, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      expect(appended).toEqual([]);
      expect(w.state(v, info, DEFAULT_SETTINGS, false)).toEqual({ kind: "stopped", reason: "boom" });
    } finally { vi.useRealTimers(); }
  });

  test("a tick far past the planned time (sleep) stops instead of sending", async () => {
    const { w, c, calls } = await setup();
    try {
      const v = view(1);
      vi.setSystemTime(NOW - MIN + 3_240_000 + 4 * MIN);
      w.tick(c, v, info, DEFAULT_SETTINGS, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(0);
      expect(w.state(v, info, DEFAULT_SETTINGS, false)).toMatchObject({ kind: "stopped", reason: expect.stringContaining("machine slept") });
    } finally { vi.useRealTimers(); }
  });

  test("reset during an in-flight refresh records nothing", async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    try {
      let release!: (value: unknown) => void;
      const c = ctx(() => new Promise((resolve) => { release = resolve; }));
      const { w, appended } = warmer();
      capture(w, 1);
      vi.setSystemTime(NOW - MIN + 3_240_000);
      w.tick(c, view(1), info, DEFAULT_SETTINGS, false);
      await vi.advanceTimersByTimeAsync(0);
      w.reset();
      release(reply);
      await vi.advanceTimersByTimeAsync(0);
      expect(appended).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});
