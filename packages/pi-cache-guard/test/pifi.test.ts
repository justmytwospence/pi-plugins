import { describe, expect, it } from "vitest";
import { statusText } from "../src/index.ts";
import { trimStatus } from "../src/context.ts";
import adapter, {
  type AdapterContext,
  CACHE_ORDER,
  cacheOrder,
  parseCacheStatus,
  parseLeanStatus,
  TRACKER_ID,
} from "../src/pifi/adapter.ts";

const last = { provider: "anthropic", model: "m", tokens: 1000, at: 0, realAt: 0 } as never;
const view = (v: object) => ({ last, ...v }) as never;
const V2 = ["adapter.trackers.v1", "ui.nodes.v2", "composer.footer.v1"];

function makeCtx(features: readonly string[] = V2, commands?: string[]) {
  const store = new Map<string, unknown>();
  const contributions = new Map<string, any>();
  const ctx: AdapterContext = {
    features,
    state: {
      get: <T>(k: string) => store.get(k) as T | undefined,
      set: (k: string, v: unknown) => {
        store.set(k, v);
      },
      delete: (k: string) => {
        store.delete(k);
      },
      keys: () => [...store.keys()],
    },
    setContribution: (id: string, c: unknown) => {
      if (c === null) contributions.delete(id);
      else contributions.set(id, c);
    },
    ...(commands ? { runCommand: (c: string) => void commands.push(c) } : {}),
  };
  return { ctx, contributions };
}

describe("cache-guard PiFi adapter", () => {
  it("parses what the plugin's status text produces", () => {
    expect(parseCacheStatus(statusText(view({ remainingMs: 59_000 }))!)).toEqual({ state: "warm", left: "0:59", estimated: false });
    expect(parseCacheStatus(statusText(view({ remainingMs: 723_000, likely: true }))!)).toEqual({ state: "warm", left: "12:03", estimated: true });
    expect(parseCacheStatus(statusText(view({ cold: { kind: "expired", idleMs: 1 } }))!)).toEqual({ state: "cold" });
    expect(parseCacheStatus(statusText(view({ cold: { kind: "idle", idleMs: 1 } }))!)).toEqual({ state: "idle" });
    expect(parseCacheStatus(statusText(view({ cold: { kind: "model", from: "a", to: "b" } }))!)).toEqual({ state: "model" });
    expect(parseCacheStatus("cache broken")).toEqual({ state: "broken" });
    expect(parseCacheStatus("\x1b[33mcache cold\x1b[0m")).toEqual({ state: "cold" });
    expect(parseCacheStatus("cache whatever")).toBeUndefined();
    expect(parseLeanStatus(trimStatus(48_000)!)).toBe("12k tokens");
    expect(parseLeanStatus("lean: nothing")).toBeUndefined();
  });

  it("publishes a Cache tracker with count and status per state", () => {
    const { ctx, contributions } = makeCtx();
    expect(adapter.onStatus("cache-guard", "cache ~12:03", ctx)).toBe(true);
    expect(contributions.get(TRACKER_ID)).toMatchObject({
      title: "Cache",
      tracker: { count: "~12:03", status: "ok", role: "metric" },
      node: { t: "section", children: [{ t: "facts", items: [{ label: "State", value: "Warm, about 12:03 left" }] }] },
    });
    adapter.onStatus("cache-guard", "cache cold", ctx);
    expect(contributions.get(TRACKER_ID).tracker).toMatchObject({ count: "cold", status: "attention" });
    adapter.onStatus("cache-guard", "cache broken", ctx);
    expect(contributions.get(TRACKER_ID).tracker).toMatchObject({ count: "broken", status: "error" });
    adapter.onStatus("lean-context", "lean: −12k tok", ctx);
    expect(contributions.get(TRACKER_ID).node.children[0].items).toContainEqual({ label: "Context trimmed", value: "12k tokens saved" });
    adapter.onStatus("cache-guard", undefined, ctx);
    expect(contributions.get(TRACKER_ID).tracker).toMatchObject({ count: "lean", status: "idle" });
    adapter.onStatus("lean-context", undefined, ctx);
    expect(contributions.has(TRACKER_ID)).toBe(false);
  });

  it("offers Show details only with adapter.commands.v1 and runCommand, and runs the status command", () => {
    const plain = makeCtx();
    adapter.onStatus("cache-guard", "cache 1:00", plain.ctx);
    expect(plain.contributions.get(TRACKER_ID).node.children).toHaveLength(1);

    const commands: string[] = [];
    const rich = makeCtx([...V2, "adapter.commands.v1"], commands);
    adapter.onStatus("cache-guard", "cache 1:00", rich.ctx);
    expect(rich.contributions.get(TRACKER_ID).node.children[1]).toEqual({
      t: "actions",
      actions: [{ id: "cache:status", label: "Show details" }],
    });
    adapter.onAction("cache:status", undefined, rich.ctx);
    adapter.onAction("other", undefined, rich.ctx);
    expect(commands).toEqual(["/cache-guard status"]);
  });

  it("is a plain label on v3 unless Show details is offered", () => {
    const quiet = makeCtx([...V2, "adapter.ui.v3"]);
    adapter.onStatus("cache-guard", "cache 1:00", quiet.ctx);
    expect(quiet.contributions.get(TRACKER_ID).tracker.detail).toBe(false);
    const older = makeCtx();
    adapter.onStatus("cache-guard", "cache 1:00", older.ctx);
    expect(older.contributions.get(TRACKER_ID).tracker.detail).toBeUndefined();
    const commands: string[] = [];
    const rich = makeCtx([...V2, "adapter.ui.v3", "adapter.commands.v1"], commands);
    adapter.onStatus("cache-guard", "cache 1:00", rich.ctx);
    expect(rich.contributions.get(TRACKER_ID).tracker.detail).toBeUndefined();
  });

  it("leaves unreadable text and pre-v2 hosts to the generic chip", () => {
    const { ctx, contributions } = makeCtx();
    expect(adapter.onStatus("cache-guard", "cache whatever", ctx)).toBe(false);
    expect(adapter.onStatus("other", "x", ctx)).toBe(false);
    expect(contributions.size).toBe(0);
    expect(adapter.onStatus("cache-guard", "cache 1:00", makeCtx([]).ctx)).toBe(false);
  });

  it("falls back to a table before ui.nodes.v2 and restores from state", () => {
    const { ctx, contributions } = makeCtx(["adapter.trackers.v1"]);
    adapter.onStatus("cache-guard", "cache cold", ctx);
    expect(contributions.get(TRACKER_ID).node.children[0].t).toBe("table");
    contributions.clear();
    adapter.onRestore(ctx);
    expect(contributions.has(TRACKER_ID)).toBe(true);
  });

  describe("structured plugin state (plugin.state.v1)", () => {
    const NOW = 1_000_000_000;
    const withNow = (fn: () => void) => {
      const real = Date.now;
      Date.now = () => NOW;
      try {
        fn();
      } finally {
        Date.now = real;
      }
    };

    it("renders the Cache tracker from structured state", () => {
      withNow(() => {
        const { ctx, contributions } = makeCtx();
        adapter.onPluginState("cache-guard", { state: "warm", expiresAt: NOW + 723_000, likely: true, warn: true }, ctx);
        expect(contributions.get(TRACKER_ID)).toMatchObject({
          tracker: { count: "~12:03", status: "ok" },
          node: { children: [{ items: [{ label: "State", value: "Warm, about 12:03 left" }] }] },
        });
        adapter.onPluginState("cache-guard", { state: "warm", expiresAt: NOW + 3_900_000 }, ctx);
        expect(contributions.get(TRACKER_ID).tracker.count).toBe("1h05m");
        adapter.onPluginState("cache-guard", { state: "cold", cold: { kind: "idle", idleMs: 5 } }, ctx);
        expect(contributions.get(TRACKER_ID).tracker).toMatchObject({ count: "cold?", status: "attention" });
        adapter.onPluginState("cache-guard", { state: "cold", cold: { kind: "model", from: "a", to: "b" } }, ctx);
        expect(contributions.get(TRACKER_ID).node.children[0].items[0].value).toMatch(/model changed/u);
        adapter.onPluginState("cache-guard", { state: "broken" }, ctx);
        expect(contributions.get(TRACKER_ID).tracker).toMatchObject({ count: "broken", status: "error" });
        adapter.onPluginState("lean-context", { savedTokens: 12_000 }, ctx);
        expect(contributions.get(TRACKER_ID).node.children[0].items).toContainEqual({ label: "Context trimmed", value: "12k tokens saved" });
        adapter.onPluginState("cache-guard", undefined, ctx);
        expect(contributions.get(TRACKER_ID).tracker).toMatchObject({ count: "lean", status: "idle" });
        adapter.onPluginState("lean-context", undefined, ctx);
        expect(contributions.has(TRACKER_ID)).toBe(false);
      });
    });

    it("prefers structured state over the status text, and status ticks keep the countdown live", () => {
      const { ctx, contributions } = makeCtx();
      const real = Date.now;
      try {
        Date.now = () => NOW;
        adapter.onPluginState("cache-guard", { state: "warm", expiresAt: NOW + 60_000 }, ctx);
        expect(adapter.onStatus("cache-guard", "cache cold", ctx)).toBe(true);
        expect(contributions.get(TRACKER_ID).tracker.count).toBe("1:00");
        Date.now = () => NOW + 5_000;
        adapter.onStatus("cache-guard", "cache 0:55", ctx);
        expect(contributions.get(TRACKER_ID).tracker.count).toBe("0:55");
      } finally {
        Date.now = real;
      }
    });

    it("ignores malformed values and other keys without throwing", () => {
      const { ctx, contributions } = makeCtx();
      for (const bad of [null, 5, "warm", [], {}, { state: "lukewarm" }, { state: "warm" }, { state: "warm", expiresAt: "soon" }, { state: "cold", cold: 3 }]) {
        expect(() => adapter.onPluginState("cache-guard", bad, ctx)).not.toThrow();
      }
      for (const bad of [null, {}, { savedTokens: "x" }, { savedTokens: -1 }, { savedTokens: NaN }]) {
        expect(() => adapter.onPluginState("lean-context", bad, ctx)).not.toThrow();
      }
      adapter.onPluginState("other", { state: "cold" }, ctx);
      expect(contributions.has(TRACKER_ID)).toBe(false);
      // A malformed value does not replace good state.
      adapter.onPluginState("cache-guard", { state: "cold" }, ctx);
      adapter.onPluginState("cache-guard", { state: "nope" }, ctx);
      expect(contributions.get(TRACKER_ID).tracker.count).toBe("cold");
    });

    it("falls back to the parsed status when no structured state arrives", () => {
      const { ctx, contributions } = makeCtx();
      adapter.onStatus("cache-guard", "cache 4:00", ctx);
      adapter.onStatus("lean-context", "lean: −3k tok", ctx);
      expect(contributions.get(TRACKER_ID)).toMatchObject({ tracker: { count: "4:00" } });
      expect(contributions.get(TRACKER_ID).node.children[0].items).toContainEqual({ label: "Context trimmed", value: "3k tokens saved" });
    });
  });
});

describe("its place in PiFi's row", () => {
  it("rests at the end and climbs to the front over a warm cache's last two minutes", () => {
    const { ctx, contributions } = makeCtx();
    adapter.onStatus("cache-guard", "cache 4:00", ctx);
    expect(contributions.get(TRACKER_ID).order).toBe(CACHE_ORDER.rest);
    adapter.onStatus("cache-guard", "cache 1:00", ctx);
    const midway = contributions.get(TRACKER_ID).order;
    expect(midway).toBeLessThan(CACHE_ORDER.rest);
    expect(midway).toBeGreaterThan(CACHE_ORDER.first);
    adapter.onStatus("cache-guard", "cache 0:10", ctx);
    expect(contributions.get(TRACKER_ID).order).toBeLessThan(midway);
    adapter.onStatus("cache-guard", "cache 0:00", ctx);
    expect(contributions.get(TRACKER_ID).order).toBe(CACHE_ORDER.first);
    adapter.onStatus("cache-guard", "cache broken", ctx);
    expect(contributions.get(TRACKER_ID).order).toBe(CACHE_ORDER.first);
    adapter.onStatus("cache-guard", "cache cold", ctx);
    expect(contributions.get(TRACKER_ID).order).toBe(CACHE_ORDER.rest);
    expect(Number.isInteger(midway)).toBe(true);
  });

  it("reads the time left from the structured state when there is one", () => {
    const { ctx } = makeCtx();
    const now = 1_000_000;
    ctx.state.set("plugin", { state: "warm", expiresAt: now + 30_000 });
    expect(cacheOrder({ state: "warm", left: "9:59", estimated: false }, ctx, now)).toBeLessThan(0);
    expect(cacheOrder(undefined, ctx, now)).toBe(CACHE_ORDER.rest);
  });
});
