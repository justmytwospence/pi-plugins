import { writeFileSync } from "node:fs";
import path from "node:path";
import { KeybindingsManager, StdinBuffer, TUI_KEYBINDINGS, getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import nextPrompt from "../src/index.ts";
import adapter, { HANDOFF_STATE, parseHandoff } from "../src/pifi/adapter.ts";
import { harness } from "./harness.ts";

const TEXT = "!i sudo -v";

/** A shell offer shown in the terminal, with the user's accept key set to Ctrl+F. */
async function setup(options: { acceptKeys?: string[]; mode?: string; text?: string } = {}) {
  writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json"), JSON.stringify({ acceptKeys: options.acceptKeys ?? ["ctrl+f"] }));
  const h = harness();
  const states: any[] = [];
  const accepted: string[] = [];
  h.pi.events.on("pifi.state.v1", ({ key, value }: any) => { if (key === HANDOFF_STATE) states.push(value); });
  h.pi.events.on("interactive-shell:suggestion-accepted", ({ text }: any) => accepted.push(text));
  nextPrompt(h.pi);
  const ctx = h.ctx({ mode: options.mode ?? "tui" });
  await h.emit("session_start", {}, ctx);
  const offer = (text = options.text ?? TEXT) => h.pi.events.emit("prompt:offer", { source: "test", text });
  offer();
  const send = (data: string) => ctx.ui.inputHandlers[0](data);
  return { h, ctx, ui: ctx.ui, states, accepted, offer, send, state: () => states.at(-1) };
}

describe("terminal handoff", () => {
  it("accepts and then submits a shell offer once each, whatever the accept key is", async () => {
    const s = await setup();
    const { accept } = s.state();
    expect(s.state()).toEqual({ version: 1, text: TEXT, accept: expect.stringMatching(/^\x1b\[>7733;\d+~$/) });
    // The key a client would have guessed is not this user's.
    expect(s.send("\t")).toBeUndefined();
    expect(s.ui.editorText).toBe("");

    expect(s.send(accept)).toEqual({ consume: true });
    expect(s.ui.editorWrites).toEqual([TEXT]);
    const { submit } = s.state();
    expect(s.state()).toEqual({ version: 1, text: TEXT, submit: expect.any(String) });
    expect(submit).not.toBe(accept);
    // A second press of the first button does nothing.
    expect(s.send(accept)).toEqual({ consume: true });
    expect(s.ui.editorWrites).toEqual([TEXT]);

    expect(s.send(submit)).toEqual({ data: "\r" });
    expect(s.state()).toBeUndefined();
    expect(s.send(submit)).toEqual({ consume: true });
    expect(s.ui.notes.map((note: any) => note.type)).toEqual(["warning", "warning"]);
  });

  it("never acts on a draft, a dialog or another offer", async () => {
    const s = await setup();
    const { accept } = s.state();
    s.ui.edit("typing");
    expect(s.send(accept)).toEqual({ consume: true });
    expect(s.ui.editorText).toBe("typing");
    s.ui.edit("");
    await Promise.resolve();
    s.ui.focus({ render: () => [] });
    expect(s.send(accept)).toEqual({ consume: true });
    s.ui.focus(s.ui.editor);
    s.h.pi.events.emit("prompt:clear", {});
    expect(s.state()).toBeUndefined();
    s.offer("!i gh auth login");
    expect(s.state().accept).not.toBe(accept);
    expect(s.send(accept)).toEqual({ consume: true });
    expect(s.ui.editorWrites).toEqual([]);
    expect(s.ui.notes).toHaveLength(3);
  });

  it("keeps one accept input while the offer is concealed and revealed", async () => {
    const s = await setup();
    const { accept } = s.state();
    s.ui.edit("draft");
    await Promise.resolve();
    s.ui.edit("");
    await Promise.resolve();
    expect(s.states).toHaveLength(1);
    s.send(accept);
    expect(s.ui.editorText).toBe(TEXT);
  });

  it("submits only the accepted command, in the focused editor, where Enter submits", async () => {
    const edited = await setup();
    edited.send(edited.state().accept);
    const { submit } = edited.state();
    edited.ui.edit(`${TEXT} -k`);
    expect(edited.state()).toBeUndefined();
    expect(edited.send(submit)).toEqual({ consume: true });

    const s = await setup();
    s.send(s.state().accept);
    const button = s.state().submit;
    s.ui.focus({ render: () => [] });
    expect(s.send(button)).toEqual({ consume: true });
    s.ui.focus(s.ui.editor);
    const keys = getKeybindings();
    try {
      setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.input.submit": "ctrl+s" }));
      expect(s.send(button)).toEqual({ consume: true });
    } finally { setKeybindings(keys); }
    expect(s.send(button)).toEqual({ data: "\r" });
  });

  it("submits what the editor made of the command", async () => {
    const s = await setup({ text: "!i printf 'a b'" });
    const set = s.ui.setEditorText;
    s.ui.setEditorText = (text: string) => set(text.replace("a b", "a    b")); // as Pi's editor does for a tab
    s.send(s.state().accept);
    expect(s.state().text).toBe("!i printf 'a    b'");
    expect(s.send(s.state().submit)).toEqual({ data: "\r" });
  });

  it("ends with a local accept, and with the session", async () => {
    const s = await setup();
    expect(s.send("\x06")).toEqual({ consume: true });
    expect(s.ui.editorText).toBe(TEXT);
    expect(s.state()).toBeUndefined();
    const other = await setup();
    await other.h.emit("session_shutdown", {}, other.ctx);
    expect(other.states).toEqual([expect.anything(), undefined]);
  });

  it("publishes nothing for prompts, slash commands or outside the terminal UI", async () => {
    for (const options of [{ text: "run the tests" }, { text: "/reload" }, { mode: "rpc" }]) {
      expect((await setup(options)).states).toEqual([]);
    }
  });

  it("continues the agent after the model's own offer, not another extension's, as an accept key does", async () => {
    const s = await setup();
    s.send(s.state().accept);
    expect(s.accepted).toEqual([]);

    const own = await setup({ text: " " });
    own.h.pi.events.on("interactive-shell:inspect", ({ reply }: any) => reply({ available: true, layout: "inline" }));
    const offered = own.h.tools.get("offer_terminal").execute("1", { command: "sudo -v" }, undefined, undefined, own.ctx);
    // Not before the command has really been drawn.
    expect(own.send(own.state().accept)).toEqual({ consume: true });
    expect(own.ui.editorText).toBe("");
    own.ui.widgetLines("next-prompt");
    expect((await offered).details.status).toBe("displayed");
    own.send(own.state().accept);
    expect(own.ui.editorText).toBe(TEXT);
    expect(own.accepted).toEqual([TEXT]);
  });

  it("reaches Pi as one input, also between ordinary keys", async () => {
    const { accept } = (await setup()).state();
    const buffer = new StdinBuffer();
    const got: string[] = [];
    buffer.on("data", (data: string) => got.push(data));
    buffer.process(`a${accept}b`);
    buffer.destroy();
    expect(got).toEqual(["a", accept, "b"]);
  });
});

describe("handoff in the PiFi adapter", () => {
  function host(features: string[]) {
    const store = new Map<string, unknown>();
    const seen: any[] = [];
    const ctx = {
      features,
      state: {
        get: <T>(k: string) => store.get(k) as T | undefined,
        set: (k: string, v: unknown) => { store.set(k, v); },
        delete: (k: string) => { store.delete(k); },
        keys: () => [...store.keys()],
      },
      setContribution: (_id: string, c: any) => { seen.push(c && c.suggestion); },
    };
    const entry = (text: string | null) => adapter.onEntry({ type: "custom", customType: "next-prompt:offer", data: { version: 1, text, kind: "command" } }, ctx);
    const state = (value: unknown) => adapter.onPluginState(HANDOFF_STATE, value, ctx);
    return { ctx, seen, entry, state };
  }

  it("adds accept to the offer, then submit after it was withdrawn", () => {
    const h = host(["composer.suggestions.v1", "composer.suggestions.v2"]);
    h.state({ version: 1, text: TEXT, accept: "A" });
    h.entry(TEXT);
    expect(h.seen).toEqual([null, { text: TEXT, kind: "command", accept: "A" }]);
    h.entry(null);
    expect(h.seen.at(-1)).toBeNull();
    h.state({ version: 1, text: TEXT, submit: "S" });
    expect(h.seen.at(-1)).toEqual({ text: TEXT, kind: "command", submit: "S" });
    h.entry("!i other");
    expect(h.seen.at(-1)).toEqual({ text: "!i other", kind: "command" });
    h.entry(null);
    h.state(undefined);
    expect(h.seen.at(-1)).toBeNull();
  });

  it("leaves hosts without composer.suggestions.v2 as they were", () => {
    const h = host(["composer.suggestions.v1"]);
    h.entry(TEXT);
    h.state({ version: 1, text: TEXT, accept: "A" });
    expect(h.seen).toEqual([{ text: TEXT, kind: "command" }]);
  });

  it("ignores other keys and unreadable state", () => {
    const h = host(["composer.suggestions.v1", "composer.suggestions.v2"]);
    adapter.onPluginState("other", { version: 1, text: TEXT, accept: "A" }, h.ctx);
    expect(h.seen).toEqual([]);
    for (const value of [null, {}, { version: 2, text: TEXT, accept: "A" }, { version: 1, text: "", accept: "A" }, { version: 1, text: TEXT, accept: 1 }]) {
      expect(parseHandoff(value)).toBeUndefined();
    }
  });
});
