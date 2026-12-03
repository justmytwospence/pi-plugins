import { describe, expect, it } from "vitest";
import { waitingStatus } from "../src/headsup/note.ts";
import adapter, { type AdapterContext, parseHeadsUpStatus, TRACKER_ID } from "../src/pifi/adapter.ts";

const V2 = ["adapter.trackers.v1", "ui.nodes.v2"];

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

const note = (kind: string, text: string) => ({ topic: "t", kind, text, detail: "" }) as never;

describe("sidebar PiFi adapter", () => {
  it("parses what the plugin's waiting status writes", () => {
    expect(parseHeadsUpStatus(waitingStatus(note("risk", "The migration drops a column: check first"), 1))).toEqual({
      count: 1,
      kind: "risk",
      text: "The migration drops a column: check first",
    });
    expect(parseHeadsUpStatus(waitingStatus(note("suspect-result", "Tests ran zero cases"), 3))).toEqual({
      count: 3,
      kind: "check this result",
      text: "Tests ran zero cases",
    });
    expect(parseHeadsUpStatus("\x1b[2m✦ heads up · risk: x\x1b[0m")).toMatchObject({ kind: "risk", text: "x" });
    expect(parseHeadsUpStatus("something else")).toBeUndefined();
  });

  it("publishes a Heads-up tracker with the note in full", () => {
    const { ctx, contributions } = makeCtx();
    expect(adapter.onStatus("sidebar-headsup", waitingStatus(note("risk", "Look here"), 3), ctx)).toBe(true);
    expect(contributions.get(TRACKER_ID)).toMatchObject({
      title: "Heads-up",
      tracker: { count: "3", status: "attention", step: "risk" },
      node: {
        t: "section",
        children: [
          { t: "badge", text: "Risk", tone: "warning" },
          { t: "text", text: "Look here" },
          { t: "text", text: "3 notes are waiting; this is the latest.", tone: "muted" },
        ],
      },
    });
    adapter.onStatus("sidebar-headsup", waitingStatus(note("risk", "Look here"), 1), ctx);
    expect(contributions.get(TRACKER_ID).tracker.count).toBeUndefined();
    expect(adapter.onStatus("sidebar-headsup", undefined, ctx)).toBe(true);
    expect(contributions.has(TRACKER_ID)).toBe(false);
  });

  it("leaves unreadable text and pre-v2 hosts to the generic chip", () => {
    const { ctx, contributions } = makeCtx();
    expect(adapter.onStatus("sidebar-headsup", "garbled", ctx)).toBe(false);
    expect(contributions.size).toBe(0);
    expect(adapter.onStatus("sidebar-headsup", waitingStatus(note("risk", "x"), 1), makeCtx([]).ctx)).toBe(false);
  });
});
