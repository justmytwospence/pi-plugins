import { expect, test, vi } from "vitest";
import { askText } from "../src/text-input.ts";

test("with remote clients, text is asked in Pi's own dialogs", async () => {
  const custom = vi.fn();
  const ctx = { mode: "tui", ui: { custom, input: async () => "typed", editor: async (_t: string, draft: string) => `${draft}!` } };
  const pi = {
    events: {
      emit: (channel: string, data: { ui?: unknown; factory?: unknown }) => {
        if (channel === "pifi.remote-ui.v1") data.ui = {};
      },
    },
  };
  expect(await askText(pi as never, ctx as never, "Why?")).toBe("typed");
  expect(await askText(pi as never, ctx as never, "Edit", { initial: "draft" })).toBe("draft!");
  expect(custom).not.toHaveBeenCalled();
});
