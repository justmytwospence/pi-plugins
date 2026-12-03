import { describe, expect, it } from "vitest";
import { formatStatus } from "../src/pressure.ts";
import adapter, { type AdapterContext, parsePressureStatus, TRACKER_ID } from "../src/pifi/adapter.ts";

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
});
