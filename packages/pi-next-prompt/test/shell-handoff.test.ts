import { describe, expect, it } from "vitest";
import nextPrompt, { OFFER_ENTRY } from "../src/index.ts";
import { harness } from "./harness.ts";

const offerEntry = (data: unknown) => ({ type: "custom", customType: OFFER_ENTRY, data });

describe("shell offers PiFi clients read", () => {
  it("publishes !i and !!i suggestions as commands, never as chat prompts", async () => {
    for (const text of ["!i sudo -v", "!!i gh auth login"]) {
      const h = harness();
      nextPrompt(h.pi);
      await h.emit("session_start", {}, h.ctx());
      h.pi.events.emit("prompt:offer", { source: "test", text });
      expect(h.entries.at(-1)).toEqual({ customType: OFFER_ENTRY, data: { version: 1, text, kind: "command" } });
    }
  });

  it.each(["session_start", "session_tree"])("withdraws an offer left in the session on %s", async (event) => {
    const h = harness();
    nextPrompt(h.pi);
    const ctx = h.ctx();
    if (event === "session_tree") await h.emit("session_start", {}, ctx);
    ctx.sessionManager.getBranch = () => [offerEntry({ version: 1, text: "!i sudo -v", kind: "command" })];
    await h.emit(event, {}, ctx);
    expect(h.entries).toEqual([{ customType: OFFER_ENTRY, data: { version: 1, text: null } }]);
  });

  it("adds nothing when the last offer was already withdrawn", async () => {
    const h = harness();
    nextPrompt(h.pi);
    const ctx = h.ctx();
    ctx.sessionManager.getBranch = () => [offerEntry({ version: 1, text: "old" }), offerEntry({ version: 1, text: null })];
    await h.emit("session_start", {}, ctx);
    expect(h.entries).toEqual([]);
  });
});
