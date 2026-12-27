import { describe, expect, it, vi } from "vitest";
import adapter, {
  type AdapterContext,
  DRAFT_ID,
  parsePluginPrompts,
  parseStashEntry,
  promptId,
  SHORTCUT_ID,
  TRACKER_ID,
} from "../src/pifi/adapter.ts";

const V2 = ["adapter.trackers.v1", "ui.nodes.v2", "composer.footer.v1"];
const V3 = [...V2, "adapter.commands.v1", "adapter.ui.v3"];
const V4 = [...V3, "plugin.state.v1", "adapter.ui.v4"];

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

const entry = (data: unknown) => ({ customType: "pi-stash.state", data });
const v2 = (...texts: string[]) => ({ version: 2, prompts: texts.map((text) => ({ text })), autoRestore: true });

describe("stash PiFi adapter", () => {
  it("reads v1 and v2 stash entries and refuses others", () => {
    expect(parseStashEntry({ version: 1, prompt: null })).toEqual([]);
    expect(parseStashEntry({ version: 1, prompt: { text: "a" } })).toEqual(["a"]);
    expect(parseStashEntry(v2("a", "b"))).toEqual(["a", "b"]);
    expect(parseStashEntry({ version: 3 })).toBeUndefined();
    expect(parseStashEntry({ version: 2, prompts: [{ text: "" }] })).toBeUndefined();
    expect(parseStashEntry(null)).toBeUndefined();
  });

  it("lists the stash newest first, with Load only where the client can insert", () => {
    const { ctx, contributions } = makeCtx(V3, []);
    adapter.onEntry(entry(v2("old\nsecond line", "new")), ctx);
    const stash = contributions.get(TRACKER_ID);
    expect(stash).toMatchObject({
      title: "Stash",
      tracker: { count: "2", status: "idle", role: "control" },
    });
    expect(stash.node.children[0].rows).toEqual([
      { title: "new", actions: [{ id: `load:1:${promptId("new")}`, label: "Load", tone: "primary", insert: "new" }] },
      {
        title: "old",
        meta: "2 lines",
        actions: [{ id: `load:2:${promptId("old\nsecond line")}`, label: "Load", tone: "primary", insert: "old\nsecond line" }],
      },
    ]);
    const older = makeCtx(V2);
    adapter.onEntry(entry(v2("a")), older.ctx);
    expect(older.contributions.get(TRACKER_ID).node.children[0].rows).toEqual([{ title: "a" }]);
    expect(older.contributions.get(TRACKER_ID).node.children).toHaveLength(1);
    expect(older.contributions.has(DRAFT_ID)).toBe(false);
  });

  it("offers Stash draft once the stash is known to be active, only on v3", () => {
    const { ctx, contributions } = makeCtx(V3, []);
    expect(contributions.has(DRAFT_ID)).toBe(false);
    adapter.onEntry(entry({ version: 1, prompt: null }), ctx);
    expect(contributions.has(TRACKER_ID)).toBe(false);
    expect(contributions.get(DRAFT_ID)).toMatchObject({
      placement: "composer.action",
      node: { t: "actions", actions: [{ id: "push", label: "Stash draft", takeDraft: true }] },
    });
    adapter.onEntry(entry(v2("a")), ctx);
    adapter.onEntry(entry({ version: 1, prompt: null }), ctx);
    expect(contributions.has(TRACKER_ID)).toBe(false);
  });

  it("runs /stash drop for Load and /stash push for a draft, as one escaped line", () => {
    const commands: string[] = [];
    const { ctx } = makeCtx(V3, commands);
    adapter.onEntry(entry(v2("a", "b")), ctx);
    adapter.onAction(`load:2:${promptId("a")}`, undefined, ctx);
    adapter.onAction("push", { draft: 'line one\nline "two"' }, ctx);
    expect(commands).toEqual([`/stash drop 2 #${promptId("a")}`, '/stash push "line one\\nline \\"two\\""']);
    expect(commands[1]).not.toContain("\n");
    adapter.onAction("push", { draft: "   " }, ctx);
    adapter.onAction("push", { draft: "x".repeat(15_001) }, ctx);
    adapter.onAction("push", undefined, ctx);
    adapter.onAction("load:x", undefined, ctx);
    expect(commands).toHaveLength(2);
  });

  it("keeps the generic chip while the stash text is unknown, and takes over once it is", () => {
    const { ctx } = makeCtx(V3, []);
    expect(adapter.onStatus("prompt-stash", "prompt stashed", ctx)).toBe(false);
    adapter.onEntry(entry(v2("a")), ctx);
    expect(adapter.onStatus("prompt-stash", "prompt stashed", ctx)).toBe(true);
    expect(adapter.onStatus("prompt-stash", undefined, ctx)).toBe(true);
    expect(adapter.onStatus("other", "x", ctx)).toBe(false);
  });

  it("does nothing before v2 and restores from state", () => {
    const old = makeCtx([]);
    adapter.onEntry(entry(v2("a")), old.ctx);
    expect(old.contributions.size).toBe(0);
    expect(adapter.onStatus("prompt-stash", "x", old.ctx)).toBe(false);

    const { ctx, contributions } = makeCtx(V3, []);
    adapter.onEntry(entry(v2("a")), ctx);
    contributions.clear();
    adapter.onRestore(ctx);
    expect(contributions.has(TRACKER_ID)).toBe(true);
    expect(contributions.has(DRAFT_ID)).toBe(true);
  });
});

describe("plugin state and shortcut (plugin.state.v1, adapter.ui.v4)", () => {
  const state = (...texts: string[]) => ({ prompts: texts.map((text) => ({ text })) });

  it("renders the stash from the plugin's state, without any entry", () => {
    const { ctx, contributions } = makeCtx(V4, []);
    adapter.onPluginState("prompt-stash", state("old", "new"), ctx);
    expect(contributions.get(TRACKER_ID).node.children[0].rows.map((r: any) => r.title)).toEqual(["new", "old"]);
    expect(adapter.onStatus("prompt-stash", "prompt stashed", ctx)).toBe(true);
    adapter.onPluginState("prompt-stash", state(), ctx);
    expect(contributions.has(TRACKER_ID)).toBe(false);
    expect(contributions.has(DRAFT_ID)).toBe(true);
  });

  it("ignores malformed state and other keys; the entries still work as the fallback", () => {
    expect(parsePluginPrompts({ prompts: [{ text: "" }] })).toBeUndefined();
    expect(parsePluginPrompts(null)).toBeUndefined();
    const { ctx, contributions } = makeCtx(V4, []);
    adapter.onPluginState("prompt-stash", { prompts: "x" }, ctx);
    adapter.onPluginState("other", state("a"), ctx);
    expect(contributions.size).toBe(0);
    adapter.onEntry(entry(v2("a")), ctx);
    expect(contributions.has(TRACKER_ID)).toBe(true);
  });

  it("binds ctrl+s to Stash draft only with adapter.ui.v4", () => {
    const { ctx, contributions } = makeCtx(V4, []);
    adapter.onPluginState("prompt-stash", state(), ctx);
    expect(contributions.get(SHORTCUT_ID)).toMatchObject({
      placement: "keyboard.shortcut",
      keys: "ctrl+s",
      node: { t: "actions", actions: [{ id: "push", takeDraft: true }] },
    });
    const old = makeCtx(V3, []);
    adapter.onPluginState("prompt-stash", state(), old.ctx);
    expect(old.contributions.has(SHORTCUT_ID)).toBe(false);
  });

  it("returns outcomes", () => {
    const commands: string[] = [];
    const { ctx } = makeCtx(V4, commands);
    expect(adapter.onAction("push", { draft: "hi" }, ctx)).toEqual({ message: "Draft stashed", tone: "success" });
    expect(adapter.onAction("push", { draft: " " }, ctx)).toEqual({ message: "The draft is empty", tone: "info" });
    adapter.onPluginState("prompt-stash", state("a"), ctx);
    expect(adapter.onAction(`load:1:${promptId("a")}`, undefined, ctx)).toEqual({ message: "Loaded into the prompt", tone: "info" });
    expect(commands).toEqual(['/stash push "hi"', `/stash drop 1 #${promptId("a")}`]);
  });

  it("loads the prompt that was shown, wherever it is by now, and nothing once it is gone", () => {
    const commands: string[] = [];
    const { ctx } = makeCtx(V4, commands);
    adapter.onPluginState("prompt-stash", state("a", "b"), ctx);
    const shown = `load:1:${promptId("b")}`;
    adapter.onPluginState("prompt-stash", state("a", "b", "c"), ctx);
    expect(adapter.onAction(shown, undefined, ctx)).toMatchObject({ tone: "info" });
    expect(commands).toEqual([`/stash drop 2 #${promptId("b")}`]);
    adapter.onPluginState("prompt-stash", state("a", "c"), ctx);
    for (const id of [shown, "load:1", "load:x", "load:"]) expect(adapter.onAction(id, undefined, ctx)).toMatchObject({ tone: "error" });
    expect(commands).toHaveLength(1);
  });

  it("loads once until the stash changes, so equal texts can both be loaded", () => {
    const commands: string[] = [];
    const { ctx } = makeCtx(V4, commands);
    adapter.onPluginState("prompt-stash", state("a", "a"), ctx);
    const load = () => (adapter.onAction(`load:1:${promptId("a")}`, undefined, ctx) as { tone: string }).tone;
    expect([load(), load()]).toEqual(["info", "error"]);
    adapter.onEntry(entry(v2("a")), ctx); // saved, but the rows still show the plugin's older state
    expect(load()).toBe("error");
    adapter.onPluginState("prompt-stash", state("a"), ctx);
    expect(load()).toBe("info");
    expect(commands).toHaveLength(2);
  });

  it("lets a Load be tried again when its drop never showed", () => {
    vi.useFakeTimers();
    try {
      const { ctx } = makeCtx(V4, []);
      adapter.onPluginState("prompt-stash", state("a"), ctx);
      const load = () => adapter.onAction(`load:1:${promptId("a")}`, undefined, ctx);
      load();
      expect(load()).toMatchObject({ tone: "error" });
      vi.advanceTimersByTime(5_000);
      expect(load()).toMatchObject({ tone: "info" });
    } finally { vi.useRealTimers(); }
  });

  it("gives different texts different ids", () => {
    const texts = ["", "a", "b", "ab", "ba", "a ", "é", "a".repeat(20_000), `${"a".repeat(19_999)}b`];
    expect(new Set(texts.map(promptId)).size).toBe(texts.length);
    for (const text of texts) expect(promptId(text)).toMatch(/^[0-9a-f]{16}$/);
  });
});
