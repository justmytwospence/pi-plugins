import assert from "node:assert/strict";
import { describe, it } from "node:test";
import adapter, { type AdapterContext, EDITOR_ID } from "../src/pifi/adapter.ts";

function makeCtx(features: readonly string[] | undefined) {
  const contributions = new Map<string, any>();
  const ctx: AdapterContext = {
    features,
    setContribution: (id: string, c: unknown) => {
      if (c === null) contributions.delete(id);
      else contributions.set(id, c);
    },
  };
  return { ctx, contributions };
}

describe("vim PiFi adapter", () => {
  it("contributes vim editing on hosts with adapter.ui.v6", () => {
    const { ctx, contributions } = makeCtx(["ui.nodes.v2", "adapter.ui.v6"]);
    adapter.onRestore(ctx);
    const c = contributions.get(EDITOR_ID);
    assert.equal(c.placement, "composer.editor");
    assert.deepEqual(c.editor, { mode: "vim" });
    assert.equal(c.node.t, "text");
  });

  it("contributes nothing on older hosts", () => {
    for (const features of [["ui.nodes.v2", "adapter.ui.v5"], [], undefined]) {
      const { ctx, contributions } = makeCtx(features);
      adapter.onRestore(ctx);
      assert.equal(contributions.size, 0);
    }
  });
});
