import { describe, expect, test } from "vitest";

import { UNEXPLAINED_IDLE_MS, detectMiss, mergeNotices, nextMissStreak, noticeLine, type Notice } from "../src/notices.ts";
import { Row, registerRowRun } from "../src/transcript-style.ts";

const text = (n: Notice) => { const l = noticeLine(n); return `${l.title}: ${l.detail}`; };

const T = Date.parse("2026-10-07T12:00:00Z");
const usage = (input: number, cacheRead: number, cacheWrite: number) => ({
  input, output: 100, cacheRead, cacheWrite,
  // $4/M input, $5/M write, $0.2/M read.
  cost: { input: input * 4e-6, cacheWrite: cacheWrite * 5e-6, cacheRead: cacheRead * 0.2e-6 },
});
const msg = (at: number, u: ReturnType<typeof usage>, model = "claude-opus-5-5") =>
  ({ role: "assistant", provider: "anthropic", model, timestamp: at, stopReason: "stop", usage: u });
const entry = (m: ReturnType<typeof msg>) => ({ type: "message", message: m });
const price = () => 0.2;

describe("detectMiss", () => {
  test("a cache-guard refresh is the previous request", () => {
    const warmed = { type: "custom", customType: "cache-guard:warm", data: { at: T - 120_000, provider: "anthropic", model: "claude-opus-5-5", usage: { input: 2, output: 1, cacheRead: 600_000, cacheWrite: 0 } } };
    const prior = [entry(msg(T - 3_720_000, usage(2, 600_000, 0))), warmed];
    const miss = detectMiss(prior, msg(T, usage(2, 0, 601_000)), price);
    expect(miss).toMatchObject({ kind: "miss", idleMs: 120_000 });
  });

  test("a re-cache after idle is a miss with its cost", () => {
    const prior = [entry(msg(T - 600_000, usage(2, 600_000, 0)))];
    const miss = detectMiss(prior, msg(T, usage(2, 0, 601_000)), price);
    expect(miss).toMatchObject({ kind: "miss", missedTokens: 600_002, modelChanged: false, idleMs: 600_000 });
    expect(text(miss!)).toBe("Cache miss after 10m idle: 600k tokens re-billed (~$2.88)");
  });

  test("a hit, a small miss, the first turn and after compaction are not", () => {
    const prior = [entry(msg(T - 60_000, usage(2, 600_000, 0)))];
    expect(detectMiss(prior, msg(T, usage(2, 600_000, 1_000)), price)).toBeUndefined();
    expect(detectMiss(prior, msg(T, usage(2, 590_000, 11_000)), price)).toBeUndefined();
    expect(detectMiss([], msg(T, usage(2, 0, 601_000)), price)).toBeUndefined();
    expect(detectMiss([...prior, { type: "compaction" }], msg(T, usage(2, 0, 50_000)), price)).toBeUndefined();
  });

  test("a model switch; a cache_warm refresh counts as the previous request", () => {
    const prior = [entry(msg(T - 60_000, usage(2, 600_000, 0), "claude-sonnet-5-5"))];
    expect(text(detectMiss(prior, msg(T, usage(2, 0, 601_000)), price)!)).toMatch(/^Cache miss after model switch: 600k/);
    const warmed = [entry(msg(T - 900_000, usage(2, 600_000, 0))),
      { type: "usage", kind: "cache_warm", provider: "anthropic", model: "claude-opus-5-5", timestamp: new Date(T - 60_000).toISOString(), usage: usage(2, 600_000, 0) }];
    expect(text(detectMiss(warmed, msg(T, usage(2, 0, 601_000)), price)!)).toMatch(/^Cache miss: 600k/);
  });

  test("warm and compaction lines", () => {
    expect(text({ kind: "warm", cost: 0.0123 })).toBe("Cache warmed: $0.0123");
    expect(text({ kind: "compaction", tokens: 650_000, cost: 1.2 })).toBe("Compaction: 650k tokens billed (~$1.20)");
  });
});

describe("warm coalescing", () => {
  test("two warms in a row become one row, Cache warmed ×2", () => {
    const branch: any[] = [];
    let renderer: any;
    const pi: any = {
      registerEntryRenderer: (_t: string, fn: unknown) => { renderer = fn; },
      on: () => {},
      appendEntry: (customType: string, data: unknown) => branch.push({ id: `e${branch.length}`, type: "custom", customType, data, timestamp: new Date().toISOString() }),
    };
    const ctx: any = { sessionManager: { getBranch: () => branch } };
    const theme: any = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s };
    const rows = registerRowRun<Notice>(pi, {
      anchorType: "cache-guard-notice-test", stateType: "cache-guard:notice-state-test",
      sameRun: (a, b) => a.kind === "warm" && b.kind === "warm", merge: mergeNotices,
      render: ({ data, time }, th) => { const l = noticeLine(data); return new Row(th, () => ({ ...l, time })); },
    });
    rows.append(ctx, { kind: "warm", cost: 0.01 });
    rows.append(ctx, { kind: "warm", cost: 0.02 });
    expect(branch.filter((e) => e.customType === "cache-guard-notice-test")).toHaveLength(1);
    const out = renderer(branch[0], { expanded: false }, theme).render(120).join("\n");
    expect(out).toContain("Cache warmed ×2");
    expect(out).toContain("$0.03");
  });
});

describe("nextMissStreak", () => {
  const miss = (extra: Partial<Extract<Notice, { kind: "miss" }>> = {}): Notice =>
    ({ kind: "miss", missedTokens: 600_000, missedCost: 3, idleMs: 10_000, modelChanged: false, ...extra });

  test("an unexplained miss extends the streak", () => {
    expect(nextMissStreak(0, miss())).toBe(1);
    expect(nextMissStreak(2, miss({ idleMs: UNEXPLAINED_IDLE_MS - 1 }))).toBe(3);
  });

  test("a miss after a long idle or a model switch is explained and resets it", () => {
    expect(nextMissStreak(2, miss({ idleMs: UNEXPLAINED_IDLE_MS }))).toBe(0);
    expect(nextMissStreak(2, miss({ modelChanged: true }))).toBe(0);
  });

  test("a hit (no notice) or a warm notice resets it", () => {
    expect(nextMissStreak(2, undefined)).toBe(0);
    expect(nextMissStreak(2, { kind: "warm", cost: 0.01 })).toBe(0);
  });
});
