import { describe, expect, it, vi } from "vitest";
import { formatStatus } from "../src/pressure.ts";
import pressureExtension, { pressureState } from "../src/index.ts";
import adapter, { type AdapterContext, parsePressureStatus, pressureOrder, TRACKER_ID } from "../src/pifi/adapter.ts";

const V2 = ["adapter.trackers.v1", "ui.nodes.v2", "composer.footer.v1"];

function makeCtx(features: readonly string[] = V2) {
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
  };
  return { ctx, contributions };
}

const TEXT = "pressure: cpu 91 ↑ hot · mem 88% used warn · top node";

describe("pressure PiFi adapter", () => {
  it("parses signals, levels, trends and the top process", () => {
    expect(parsePressureStatus(TEXT)).toEqual([
      { label: "cpu", value: "91", level: "hot", trend: "up" },
      { label: "mem", value: "88% used", level: "warn" },
      { label: "top", value: "node" },
    ]);
    expect(parsePressureStatus(`\x1b[31m${TEXT}\x1b[0m`)).toHaveLength(3);
    expect(parsePressureStatus("pressure: thermal hot")).toEqual([{ label: "thermal", value: "", level: "hot" }]);
    expect(parsePressureStatus("nothing")).toBeUndefined();
    expect(parsePressureStatus("pressure: ")).toBeUndefined();
  });

  it("reads what the plugin's own formatter writes", () => {
    const view = {
      visible: true,
      episode: ["cpu", "mem"],
      levels: { cpu: "hot", mem: "warn", load: "ok", swap: "ok" },
      trends: { cpu: "up" },
      reading: { cpu: 91, loadPerCore: 1, memory: { source: "darwin", usedPercent: 88 } },
    } as never;
    const text = formatStatus(view, "node")!;
    expect(parsePressureStatus(text)?.map((i) => i.label)).toEqual(["cpu", "mem", "top"]);
  });

  it("publishes a Pressure tracker with rows toned by level", () => {
    const { ctx, contributions } = makeCtx();
    expect(adapter.onStatus("pressure", TEXT, ctx)).toBe(true);
    expect(contributions.get(TRACKER_ID)).toMatchObject({
      title: "Pressure",
      node: {
        t: "rows",
        rows: [
          { title: "CPU", status: "91", tone: "danger", meta: "rising" },
          { title: "Memory", status: "88% used", tone: "warning" },
          { title: "Top process", status: "node", tone: "muted" },
        ],
      },
      tracker: { count: "cpu 91", status: "error", role: "metric" },
    });
    adapter.onStatus("pressure", "pressure: thermal hot", ctx);
    expect(contributions.get(TRACKER_ID).node.rows[0]).toMatchObject({ title: "Thermal", status: "hot", tone: "danger" });
    expect(adapter.onStatus("pressure", undefined, ctx)).toBe(true);
    expect(contributions.has(TRACKER_ID)).toBe(false);
  });

  it("leaves unreadable text and pre-v2 hosts to the generic chip", () => {
    const { ctx, contributions } = makeCtx();
    expect(adapter.onStatus("pressure", "garbled", ctx)).toBe(false);
    expect(adapter.onStatus("other", TEXT, ctx)).toBe(false);
    expect(contributions.size).toBe(0);
    expect(adapter.onStatus("pressure", TEXT, makeCtx([]).ctx)).toBe(false);
  });

  it("renders from the plugin's structured state, preferring it over status text", () => {
    const { ctx, contributions } = makeCtx();
    const state = {
      signals: [
        { signal: "cpu", level: "hot", trend: "up", value: 91 },
        { signal: "mem", level: "warn", value: "88% used" },
      ],
      top: { by: "cpu", rows: [{ name: "node", pid: 1, cpu: 90, rssKb: 10 }] },
    };
    adapter.onPluginState("pressure", state, ctx);
    expect(contributions.get(TRACKER_ID)).toMatchObject({
      node: {
        rows: [
          { title: "CPU", status: "91", tone: "danger", meta: "rising" },
          { title: "Memory", status: "88% used", tone: "warning" },
          { title: "Top process", status: "node", tone: "muted" },
        ],
      },
      tracker: { count: "cpu 91", status: "error" },
    });
    expect(ctx.state.get("plugin")).toEqual(state);
    // The status text still reports true (hides the generic chip) but the structured state wins.
    expect(adapter.onStatus("pressure", "pressure: thermal hot", ctx)).toBe(true);
    expect(contributions.get(TRACKER_ID).node.rows[0]).toMatchObject({ title: "CPU" });
    adapter.onPluginState("pressure", undefined, ctx);
    expect(contributions.get(TRACKER_ID).node.rows[0]).toMatchObject({ title: "Thermal" });
  });

  it("ignores malformed or foreign structured state", () => {
    const { ctx, contributions } = makeCtx();
    for (const bad of [null, 3, "x", [], {}, { signals: "no" }, { signals: [{ level: "hot" }] }, { signals: [] }]) {
      expect(() => adapter.onPluginState("pressure", bad, ctx)).not.toThrow();
    }
    adapter.onPluginState("other", { signals: [{ signal: "cpu", level: "hot" }] }, ctx);
    expect(contributions.size).toBe(0);
    expect(ctx.state.get("plugin")).toBeUndefined();
  });
});

describe("pressure plugin state", () => {
  const view = {
    visible: true,
    episode: ["cpu", "load", "mem", "heat", "swap"],
    levels: { cpu: "hot", mem: "warn", load: "ok", heat: "ok", swap: "ok" },
    trends: { cpu: "up" },
    reading: { cpu: 90.6, loadPerCore: 1.234, memory: { source: "darwin", usedPercent: 88.2 }, swapInBps: 2048 },
  } as never;

  it("builds the structured state with the top process rows", () => {
    const state = pressureState(view, [{ pid: 7, cpu: 90, rssKb: 100, name: "node", context: "app" }]);
    expect(state.signals).toEqual([
      { signal: "cpu", level: "hot", trend: "up", value: 91 },
      { signal: "load", level: "ok", value: 1.2 },
      { signal: "mem", level: "warn", value: "88% used" },
      { signal: "thermal", level: "ok" },
      { signal: "swap-in", level: "ok", value: expect.any(String) },
    ]);
    expect(state.top).toEqual({ by: "cpu", rows: [{ name: "node (app)", pid: 7, cpu: 90, rssKb: 100 }] });
    expect(pressureState(view, []).top).toBeUndefined();
  });

  it("emits pifi.state.v1 once per change and clears it on shutdown", async () => {
    const emitted: { key: string; value: unknown }[] = [];
    const handlers = new Map<string, (...a: any[]) => unknown>();
    const commands = new Map<string, any>();
    const pi: any = {
      on: (e: string, h: any) => handlers.set(e, h),
      registerCommand: (n: string, c: any) => commands.set(n, c),
      events: { emit: (_c: string, d: any) => emitted.push(d) },
    };
    pressureExtension(pi);
    const ctx: any = { hasUI: true, ui: { setStatus() {}, notify() {}, theme: { fg: (_c: string, t: string) => t } } };
    await handlers.get("session_start")!({}, ctx);
    await commands.get("pressure").handler("show", ctx);
    await vi.waitFor(() => expect(emitted.some((e) => e.value !== undefined)).toBe(true), { timeout: 3000 });
    const shown = emitted.filter((e) => e.key === "pressure" && e.value !== undefined);
    expect((shown[0].value as { signals: unknown[] }).signals.length).toBeGreaterThan(0);
    const before = emitted.length;
    await handlers.get("session_shutdown")!({}, ctx);
    expect(emitted.length).toBe(before + 1);
    expect(emitted.at(-1)).toEqual({ key: "pressure", value: undefined });
    await handlers.get("session_shutdown")!({}, ctx);
    expect(emitted.length).toBe(before + 1);
  });
});

describe("its place in PiFi's row", () => {
  it("stays with the telemetry until a hot reading holds things up", () => {
    expect(pressureOrder("ok")).toBe(70);
    expect(pressureOrder("attention")).toBe(70);
    expect(pressureOrder("error")).toBe(0);
  });
});
