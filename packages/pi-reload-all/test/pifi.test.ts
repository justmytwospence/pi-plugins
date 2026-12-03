import assert from "node:assert/strict";
import { describe, it } from "node:test";
import adapter, { type AdapterContext, parseReloadStatus, TRACKER_ID } from "../src/pifi/adapter.ts";

function makeCtx(features: readonly string[] = ["adapter.trackers.v1", "ui.nodes.v2"]) {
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

describe("reload-all PiFi adapter", () => {
  it("parses the plugin's status text", () => {
    assert.deepEqual(parseReloadStatus("reload pending"), {});
    assert.deepEqual(parseReloadStatus("reload pending: typing"), { reason: "typing" });
    assert.deepEqual(parseReloadStatus("\x1b[33mreload pending: an open dialog\x1b[0m"), { reason: "an open dialog" });
    assert.equal(parseReloadStatus("something else"), undefined);
  });

  it("publishes a Reload tracker with the reason and removes it when cleared", () => {
    const { ctx, contributions } = makeCtx();
    assert.equal(adapter.onStatus("reload-all", "reload pending: a question", ctx), true);
    const c = contributions.get(TRACKER_ID);
    assert.equal(c.title, "Reload");
    assert.deepEqual(c.tracker, { status: "attention", step: "a question" });
    assert.deepEqual(c.node.children[1], { t: "facts", items: [{ label: "Waiting for", value: "a question" }] });
    adapter.onStatus("reload-all", "reload pending", ctx);
    assert.equal(contributions.get(TRACKER_ID).node.children.length, 1);
    assert.deepEqual(contributions.get(TRACKER_ID).tracker, { status: "attention" });
    assert.equal(adapter.onStatus("reload-all", undefined, ctx), true);
    assert.equal(contributions.has(TRACKER_ID), false);
  });

  it("is a plain label on hosts with adapter.ui.v3", () => {
    const v3 = makeCtx(["adapter.trackers.v1", "ui.nodes.v2", "adapter.ui.v3"]);
    adapter.onStatus("reload-all", "reload pending: typing", v3.ctx);
    assert.equal(v3.contributions.get(TRACKER_ID).tracker.detail, false);
    const older = makeCtx();
    adapter.onStatus("reload-all", "reload pending: typing", older.ctx);
    assert.equal(older.contributions.get(TRACKER_ID).tracker.detail, undefined);
  });

  it("leaves unreadable text, other keys and pre-v2 hosts to the generic chip", () => {
    const { ctx, contributions } = makeCtx();
    assert.equal(adapter.onStatus("reload-all", "nope", ctx), false);
    assert.equal(adapter.onStatus("other", "reload pending", ctx), false);
    assert.equal(contributions.size, 0);
    assert.equal(adapter.onStatus("reload-all", "reload pending", makeCtx([]).ctx), false);
  });

  it("renders the reason from the plugin's structured state, preferring it over status text", () => {
    const { ctx, contributions } = makeCtx();
    adapter.onPluginState("reload-all", { pending: true, reason: "typing", since: 5 }, ctx);
    const c = contributions.get(TRACKER_ID);
    assert.deepEqual(c.tracker, { status: "attention", step: "typing" });
    assert.deepEqual(c.node.children[1], { t: "facts", items: [{ label: "Waiting for", value: "typing" }] });
    assert.equal(adapter.onStatus("reload-all", "reload pending: a question", ctx), true);
    assert.equal(contributions.get(TRACKER_ID).tracker.step, "typing");
    adapter.onPluginState("reload-all", { pending: true, since: 6 }, ctx);
    assert.equal(contributions.get(TRACKER_ID).node.children.length, 1);
    adapter.onPluginState("reload-all", undefined, ctx);
    assert.equal(contributions.get(TRACKER_ID).tracker.step, "a question");
  });

  it("ignores malformed or foreign structured state", () => {
    const { ctx, contributions } = makeCtx();
    for (const bad of [null, 3, "x", [], {}, { pending: false }, { pending: true, reason: 4 }]) {
      assert.doesNotThrow(() => adapter.onPluginState("reload-all", bad, ctx));
    }
    adapter.onPluginState("other", { pending: true, since: 1 }, ctx);
    assert.equal(contributions.size, 0);
    assert.equal(ctx.state.get("plugin"), undefined);
  });
});
