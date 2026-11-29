import { mkdtempSync } from "node:fs";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import nextPrompt, { DEFAULT_CONFIG, SECTION, ghostLine, ghostLines, processAssistant, vet } from "../src/index.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { INSTRUCTION, PROMPT_OFFER_INSTRUCTION } from "../src/tag.ts";
import { fakeJev, harness } from "./harness.ts";

const TAB = "\t";
const RIGHT = "\x1b[C";

beforeEach(() => {
  // No config files: defaults only.
  const root = mkdtempSync("/tmp/next-prompt-");
  process.env.XDG_CONFIG_HOME = path.join(root, "xdg");
  process.env.PI_CODING_AGENT_DIR = path.join(root, "pi");
});

function assistant(text: string, extra: any[] = []) {
  return { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text }, ...extra], stopReason: "stop" };
}

async function setup(answer: (q: any, s: any) => any = () => ({ useful: { type: "bool", probability: 0.9 } }), ghost = false) {
  const h = harness();
  const diagnostics = nextPrompt(h.pi);
  const jev = fakeJev(answer);
  const ctx = h.ctx({ modelRegistry: jev.registry, cwd: mkdtempSync("/tmp/next-prompt-cwd-") });
  if (ghost) ctx.ui.editor.render = () => ["\x1b[7m \x1b[0m"];
  await h.emit("session_start", { type: "session_start" }, ctx);
  /** One run: prompt, assistant messages, settle with `outcome`. */
  const run = async (prompt: string, texts: string[], outcome = "completed") => {
    const options = { sections: {} as Record<string, string> };
    await h.emit("input", { type: "input", text: prompt }, ctx);
    await h.emit("before_agent_start", { type: "before_agent_start", prompt, systemPromptOptions: options }, ctx);
    await h.emit("agent_start", { type: "agent_start" }, ctx);
    const replaced: any[] = [];
    for (const text of texts) {
      const message = assistant(text);
      const result: any = await h.emit("message_end", { type: "message_end", message }, ctx);
      replaced.push(result?.message ?? message);
    }
    await h.emit("agent_before_settle", { type: "agent_before_settle", outcome, entries: [], continue: false }, ctx);
    await h.emit("agent_settled", { type: "agent_settled" }, ctx);
    return { options, replaced };
  };
  return { h, ctx, jev, run, ui: ctx.ui, diagnostics };
}

test("the instruction is added as one prompt section", async () => {
  const { run } = await setup();
  const { options } = await run("fix it", ["Fixed."]);
  expect(options.sections).toEqual({ [SECTION]: INSTRUCTION + PROMPT_OFFER_INSTRUCTION });
});

test("custom starts retain guidance and the last user prompt", async () => {
  const { h, ctx, run, jev } = await setup();
  await run("fix the tests", ["Working."]);
  const options = { sections: {} };
  await h.emit("before_agent_start", { messageType: "custom", message: { content: "Job finished" }, systemPromptOptions: options }, ctx);
  expect(options.sections).toEqual({ [SECTION]: INSTRUCTION + PROMPT_OFFER_INSTRUCTION });
  await h.emit("agent_start", {}, ctx);
  await h.emit("message_end", { message: assistant("Done.\n<next>Review the diff</next>") }, ctx);
  await h.emit("agent_before_settle", { outcome: "completed", entries: [], continue: false }, ctx);
  await h.emit("agent_settled", {}, ctx);
  expect(jev.calls.at(-1)?.state.last_user_prompt).toBe("fix the tests");
});

test.each([{ hasUI: false }, { mode: "rpc", hasUI: false }, { mode: "print" }])("noninteractive contexts get neither instruction (%j)", async overrides => {
  const h = harness();
  nextPrompt(h.pi);
  const ctx = h.ctx(overrides);
  await h.emit("session_start", {}, ctx);
  const options = { sections: {} };
  await h.emit("before_agent_start", { prompt: "x", systemPromptOptions: options }, ctx);
  expect(options.sections).toEqual({});
});

test("a tagged answer is stripped, vetted and shown below the editor", async () => {
  const { run, ui, jev } = await setup();
  const { replaced } = await run("rename foo to bar in a.ts", ["Renamed.\n\n<next>Run the tests</next>"]);
  expect(replaced[0].content[1].text).toBe("Renamed.");
  expect(replaced[0].content[0].type).toBe("thinking");
  expect(replaced[0].role).toBe("assistant");
  expect(jev.calls[0]!.state).toEqual({ last_user_prompt: "rename foo to bar in a.ts", assistant_text_tail: "Renamed.", suggestion: "Run the tests" });
  expect(ui.widgets.get("next-prompt").opts).toEqual({ placement: "belowEditor" });
  expect(ui.widgetLines("next-prompt")).toEqual(["→ Run the tests  Tab to accept"]);
});

const CUR = "\x1b[7m \x1b[0m";
const plain = (s: string) => s;

/** A fake editor drawn like pi's: borders around one padded content line with the cursor. */
function fakeEditor(ui: any) {
  return {
    [Symbol.for("pi-plugins.editor-surface.v1")]: "main",
    isShowingAutocomplete: () => false,
    getText: () => ui.editorText,
    render(width: number) {
      const body = ui.editorText === "" ? ` ${CUR}` : ` ${ui.editorText}${CUR}`;
      return ["-".repeat(width), body + " ".repeat(Math.max(0, width - body.length + CUR.length - 1)), "-".repeat(width)];
    },
  };
}

/** Give the harness a TUI whose focused component is `editor`, handed to widget factories as pi does. */
function withTui(ui: any, editor: any) {
  const tui = { terminal: { columns: 40 }, getFocusedComponent: () => editor, renders: 0, requestRender: () => tui.renders++ };
  ui.theme = { fg: (_c: string, s: string) => s };
  ui.setWidget = (key: string, content: any, opts?: any) => {
    if (typeof content === "function") content(tui, ui.theme);
    if (content === undefined) ui.widgets.delete(key);
    else ui.widgets.set(key, { content, opts });
  };
  return tui;
}

test("ghostLine puts the suggestion at the cursor, dim, and keeps the width", () => {
  const line = ` ${CUR}${" ".repeat(38)}`;
  const out = ghostLine(line, "Run it", 40, (s) => `<${s}>`)!;
  expect(out).toBe(` \x1b[7mR\x1b[0m<un it>${" ".repeat(31)}`);
  expect(visibleWidth(ghostLine(` ${CUR}${" ".repeat(8)}`, "A long suggestion", 10, plain)!)).toBe(10);
  const hw = ghostLine(` \x1b_pi:c\x07${" ".repeat(39)}`, "Run it", 40, (s) => `<${s}>`)!;
  expect(hw).toBe(` \x1b_pi:c\x07<Run it>${" ".repeat(31)}`);
  expect(ghostLine("no cursor here", "x", 20, plain)).toBeUndefined();
});

test("the suggestion is drawn inside the empty editor, not below it", async () => {
  const { run, ui } = await setup();
  const editor = fakeEditor(ui);
  const tui = withTui(ui, editor);
  await run("rename foo", ["Done.\n<next>Run the tests</next>"]);
  expect(ui.widgets.size).toBe(0);
  expect(editor.render(40)[1]).toContain("\x1b[7mR\x1b[0mun the tests ")
  expect(editor.render(40)[1]).not.toContain("Tab to accept");
  expect(tui.renders).toBeGreaterThan(0);
  ui.press("\t");
  expect(ui.editorText).toBe("Run the tests");
  expect(Object.hasOwn(editor, "render")).toBe(true);
  expect(editor.render(40)[1]).not.toContain("Run the tests ");
});

test("typing hides the ghost text and restores the editor", async () => {
  const { run, ui } = await setup();
  const editor = fakeEditor(ui);
  const original = editor.render;
  withTui(ui, editor);
  await run("rename foo", ["Done.\n<next>Run the tests</next>"]);
  ui.press("x", "x");
  await new Promise((r) => setTimeout(r, 0));
  expect(editor.render).toBe(original);
  expect(editor.render(40)[1]).not.toContain("Run the tests");
});

test("deleting everything typed brings the ghost text back", async () => {
  const { run, ui } = await setup();
  const editor = fakeEditor(ui);
  withTui(ui, editor);
  await run("rename foo", ["Done.\n<next>Run the tests</next>"]);
  ui.press("x", "x");
  await new Promise((r) => setTimeout(r, 0));
  expect(editor.render(40)[1]).not.toContain("Run the tests");
  ui.editorText = "";
  ui.press("\x7f");
  await new Promise((r) => setTimeout(r, 0));
  expect(editor.render(40)[1]).toContain("\x1b[7mR\x1b[0mun the tests ");
  ui.press(TAB);
  expect(ui.editorText).toBe("Run the tests");
});

test("sending a prompt drops the suggestion for good", async () => {
  const { h, run, ui, ctx } = await setup();
  await run("go", ["Done.\n<next>Run the tests</next>"]);
  ui.press("a", "a");
  await new Promise((r) => setTimeout(r, 0));
  await h.emit("input", { type: "input", text: "a" }, ctx);
  ui.editorText = "";
  ui.press("\x7f");
  await new Promise((r) => setTimeout(r, 0));
  expect(ui.widgets.size).toBe(0);
});

test("no tag, nothing shown and no Jev call", async () => {
  const { run, ui, jev } = await setup();
  const { replaced } = await run("what is 2+2", ["4"]);
  expect(replaced[0].content[1].text).toBe("4");
  expect(ui.widgets.size).toBe(0);
  expect(jev.calls).toHaveLength(0);
});

test("aborted or failed runs show nothing", async () => {
  for (const outcome of ["aborted", "error"]) {
    const { run, ui } = await setup();
    await run("go", ["Partial.\n<next>Continue</next>"], outcome);
    expect(ui.widgets.size).toBe(0);
  }
});

test("only the last assistant message counts", async () => {
  const { run, ui } = await setup();
  await run("go", ["Looking.\n<next>Stale</next>", "Done, nothing left."]);
  expect(ui.widgets.size).toBe(0);
});

test("Jev below the threshold holds the suggestion back; failure shows it", async () => {
  const low = await setup(() => ({ useful: { type: "bool", probability: 0.3 } }));
  await low.run("go", ["Done.\n<next>Do more</next>"]);
  expect(low.ui.widgets.size).toBe(0);
  const failing = await setup(() => ({ stopReason: "error", errorMessage: "No API key for typesafe", answers: {}, model: "x" }));
  await failing.run("go", ["Done.\n<next>Run the tests</next>"]);
  expect(failing.ui.widgetLines("next-prompt")).toEqual(["→ Run the tests  Tab to accept"]);
});

test("vet with Jev off shows without asking", async () => {
  const verdict = await vet(undefined, { ...DEFAULT_CONFIG.jev, enabled: false }, { suggestion: "x", userPrompt: "", assistantTail: "" });
  expect(verdict.show).toBe(true);
});

test("Tab or Right on an empty editor fills it and hides the line", async () => {
  for (const key of [TAB, RIGHT]) {
    const { run, ui } = await setup();
    await run("go", ["Done.\n<next>Run the tests</next>"]);
    expect(ui.press(key)).toBe(true);
    expect(ui.editorText).toBe("Run the tests");
    expect(ui.widgets.size).toBe(0);
    // A second Tab is the editor's again.
    expect(ui.press(key)).toBe(false);
  }
});

test("typing dismisses; Tab with text in the editor is not ours", async () => {
  const { run, ui } = await setup();
  await run("go", ["Done.\n<next>Run the tests</next>"]);
  expect(ui.press("a", "a")).toBe(false);
  await new Promise((r) => setTimeout(r, 5));
  expect(ui.widgets.size).toBe(0);
  expect(ui.press(TAB)).toBe(false);
  expect(ui.editorText).toBe("a");
  ui.editorText = "";
  ui.press("\x7f");
  await new Promise((r) => setTimeout(r, 5));
  expect(ui.widgetLines("next-prompt")).toEqual(["→ Run the tests  Tab to accept"]);
});

test("prompt:take-next hands the shown suggestion to pi-stash and withdraws it", async () => {
  const { h, run, ui } = await setup();
  await run("go", ["Done.\n<next>Run the tests</next>"]);
  // A draft in the editor: the suggestion is not the draft.
  ui.editorText = "draft";
  const blocked: { text?: string } = {};
  h.pi.events.emit("prompt:take-next", blocked);
  expect(blocked.text).toBeUndefined();
  ui.editorText = "";
  const request: { text?: string } = {};
  h.pi.events.emit("prompt:take-next", request);
  expect(request.text).toBe("Run the tests");
  expect(ui.widgets.size).toBe(0);
  // Taken for good: neither Tab nor a later key brings it back.
  expect(ui.press(TAB)).toBe(false);
  ui.press("\x13");
  await new Promise((r) => setTimeout(r, 5));
  expect(ui.widgets.size).toBe(0);
  const again: { text?: string } = {};
  h.pi.events.emit("prompt:take-next", again);
  expect(again.text).toBeUndefined();
});

test("key releases and non-typing keys keep the suggestion", async () => {
  const { run, ui } = await setup();
  await run("go", ["Done.\n<next>Run the tests</next>"]);
  ui.press("\x1b[9;1:3u"); // kitty Tab release
  ui.press("\x1b[A"); // up, editor stays empty
  await new Promise((r) => setTimeout(r, 5));
  expect(ui.widgets.size).toBe(1);
});

test("a new run, compaction and a new session clear it", async () => {
  for (const event of ["agent_start", "session_compact", "session_tree", "model_select", "session_start", "session_shutdown"]) {
    const { h, run, ui, ctx } = await setup();
    await run("go", ["Done.\n<next>Run the tests</next>"]);
    await h.emit(event, { type: event }, ctx);
    expect(ui.widgets.size).toBe(0);
  }
});

test("/next-prompt off stops the instruction and the line", async () => {
  const { h, run, ui, ctx } = await setup();
  await h.commands.get("next-prompt").handler("off", ctx);
  const { options } = await run("go", ["Done.\n<next>Run the tests</next>"]);
  expect(options.sections).toEqual({});
  expect(ui.widgets.size).toBe(0);
  await h.commands.get("next-prompt").handler("status", ctx);
  expect(ui.notes.at(-1).message).toContain("next-prompt off");
});

async function status(s: Awaited<ReturnType<typeof setup>>) {
  await s.h.commands.get("next-prompt").handler("status", s.ctx);
  return (s.ui.notes.at(-1).message as string).replace(/\s+/g, " ");
}

test("status distinguishes model omission from a veto and clears a previous verdict", async () => {
  const s = await setup(() => ({ useful: { type: "bool", probability: 0.1 } }));
  await s.run("go", ["Done.\n<next>Run tests</next>"]);
  expect(await status(s)).toContain("vet vetoed");
  await s.run("go", ["Looking.\n<next>Stale</next>", "All done."]);
  const diagnostic = await status(s);
  expect(diagnostic).toContain("instruction injected");
  expect(diagnostic).toContain("no tag emitted (model omission/abstention)");
  expect(diagnostic).toContain("Turn: idle, completed");
  expect(diagnostic).toContain("vet not run");
  expect(diagnostic).toContain("Offer: none");
  expect(s.jev.calls).toHaveLength(1);
});

test("status distinguishes invalid tags and incomplete runs without classifying", async () => {
  const s = await setup();
  await s.run("go", ["Done.\n<next>   </next>"]);
  expect(await status(s)).toContain("invalid tag (empty or over maxChars)");
  await s.run("go", ["Partial.\n<next>Continue</next>"], "aborted");
  expect(await status(s)).toContain("Turn: idle, aborted");
  expect(await status(s)).toContain("valid tag");
  expect(s.jev.calls).toHaveLength(0);
});

test("a draft conceals an approved suggestion until the editor is empty", async () => {
  const s = await setup();
  s.ui.editorText = "existing draft";
  await s.run("go", ["Done.\n<next>Run tests</next>"]);
  const diagnostic = await status(s);
  expect(diagnostic).toContain("vet approved");
  expect(diagnostic).toContain("editor: nonempty (draft)");
  expect(diagnostic).toContain("Offer: concealed");
  expect(s.ui.widgets.size).toBe(0);
  expect(s.ui.press(TAB)).toBe(false);
  expect(s.ui.editorText).toBe("existing draft");
  // Simulate pi-stash's programmatic clear, with no terminal key to trigger reconciliation.
  s.ui.setEditorText("");
  await Promise.resolve();
  expect(s.ui.editorWrites).toEqual([""]);
  expect(s.ui.widgetLines("next-prompt")).toEqual(["→ Run tests  Tab to accept"]);
  expect(s.ui.press(TAB)).toBe(true);
  expect(s.ui.editorText).toBe("Run tests");
});

test.each([false, true].flatMap(ghost => ["automatic", "external"].map(kind => ({ ghost, kind }))))("$kind proposal reveals through programmatic edits without another key (ghost=$ghost)", async ({ ghost, kind }) => {
  const s = await setup(undefined, ghost);
  const text = "Run the tests";
  const render = () => ghost ? s.ui.renderEditor() : s.ui.widgetLines("next-prompt");
  s.ui.setEditorText("PRIVATE_INITIAL_DRAFT");
  if (kind === "automatic") await s.run("go", [`Done.\n<next>${text}</next>`]);
  else s.h.pi.events.emit("prompt:offer", { source: "fixture", text });
  expect(s.diagnostics().offer).toBe("concealed");
  expect(s.ui.widgets.size).toBe(0);
  expect(s.ui.press(TAB)).toBe(false);
  expect(s.ui.editorText).toBe("PRIVATE_INITIAL_DRAFT");
  const clearWrites = ["PRIVATE_INITIAL_DRAFT", ""];
  s.ui.setEditorText("");
  await Promise.resolve();
  expect(render()?.join("").replace(/\x1b\[[0-9;]*m/g, "")).toContain(text);
  expect(s.ui.editorWrites).toEqual(clearWrites);
  for (const draft of ["PRIVATE_RESTORED_DRAFT", "PRIVATE_SWAPPED_DRAFT"]) {
    s.ui.setEditorText(draft);
    // Output cannot leak a ghost/widget frame between the write and observer microtask.
    expect(render()?.join("") ?? "").not.toContain(text);
    const take: { text?: string } = {};
    s.h.pi.events.emit("prompt:take-next", take);
    expect(take).toEqual({});
    expect(s.ui.press(RIGHT)).toBe(false);
    await Promise.resolve();
    expect(s.ui.widgets.size).toBe(0);
    expect(s.diagnostics().offer).toBe("concealed");
    expect(s.ui.editorText).toBe(draft);
    s.ui.setEditorText("");
    await Promise.resolve();
    expect(render()?.join("").replace(/\x1b\[[0-9;]*m/g, "")).toContain(text);
    clearWrites.push(draft, "");
    expect(s.ui.editorWrites).toEqual(clearWrites);
  }
  expect(s.jev.calls).toHaveLength(kind === "automatic" ? 1 : 0);
  expect(s.ui.press(TAB)).toBe(true);
  expect(s.ui.editorWrites).toEqual([...clearWrites, text]);
  expect(s.h.messages).toEqual([]);
  await s.h.emit("session_shutdown", {}, s.ctx);
});

test.each([false, true])("external withdrawal prevents a scheduled clear from revealing the old offer (ghost=%s)", async ghost => {
  const s = await setup(undefined, ghost);
  s.ui.edit("private draft");
  s.h.pi.events.emit("prompt:offer", { source: "fixture", text: "Withdrawn offer" });
  s.ui.setEditorText("");
  s.h.pi.events.emit("prompt:offer", { source: "fixture" });
  await Promise.resolve();
  const render = () => ghost ? s.ui.renderEditor() : s.ui.widgetLines("next-prompt");
  expect(render()?.join("") ?? "").not.toContain("Withdrawn");
  expect(s.diagnostics().offer).toBe("none");
  expect(s.ui.widgets.size).toBe(0);
  expect(s.ui.press(TAB)).toBe(false);
  expect(s.ui.editorWrites).toEqual([""]);
  expect(s.jev.calls).toEqual([]);
  await s.h.emit("session_shutdown", {}, s.ctx);
});

test.each([false, true])("programmatic clear and replacement keep the latest external offer only (ghost=%s)", async ghost => {
  const s = await setup(undefined, ghost);
  s.ui.edit("draft");
  s.h.pi.events.emit("prompt:offer", { source: "fixture", text: "Old proposal" });
  s.ui.edit("");
  s.h.pi.events.emit("prompt:offer", { source: "fixture", text: "New proposal" });
  s.ui.edit("restored draft");
  s.ui.edit("");
  await Promise.resolve();
  const lines = ghost ? s.ui.renderEditor() : s.ui.widgetLines("next-prompt");
  expect(lines?.join("").replace(/\x1b\[[0-9;]*m/g, "")).toContain("New proposal");
  expect(lines?.join("")).not.toContain("Old proposal");
  expect(s.ui.press(TAB)).toBe(true);
  expect(s.ui.editorWrites).toEqual(["New proposal"]);
  await s.h.emit("session_shutdown", {}, s.ctx);
});

test("harness user and programmatic edits emit onChange with the live editor receiver", () => {
  const h = harness();
  const { ui } = h.ctx();
  const calls: Array<{ receiver: unknown; text: string }> = [];
  ui.editor.onChange = function (this: unknown, text: string) { calls.push({ receiver: this, text }); };
  ui.edit("user draft");
  ui.setEditorText("programmatic draft");
  ui.editor.setText("editor draft");
  ui.press("x", "x");
  ui.editorText = "direct race write";
  expect(calls).toEqual(["user draft", "programmatic draft", "editor draft", "editor draftx"].map(text => ({ receiver: ui.editor, text })));
  expect(ui.editorWrites).toEqual(["programmatic draft"]);
  expect(ui.editorText).toBe("direct race write");
});

test("status exposes unobserved settlement boundaries rather than implying a veto", async () => {
  const s = await setup();
  await s.h.emit("agent_start", {}, s.ctx);
  await s.h.emit("message_end", { message: assistant("Done.\n<next>Run tests</next>") }, s.ctx);
  await s.h.emit("agent_end", {}, s.ctx);
  expect(await status(s)).toContain("Turn: busy, not settled");
  await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
  expect(await status(s)).toContain("Turn: busy, completed (before settlement)");
  expect(s.jev.calls).toHaveLength(0);
});

test("status reports fallback and ghost offers separately", async () => {
  const s = await setup();
  await s.run("go", ["Done.\n<next>Run tests</next>"]);
  expect(await status(s)).toContain("Offer: fallback widget");
  withTui(s.ui, fakeEditor(s.ui));
  await s.run("go", ["Done.\n<next>Run tests</next>"]);
  expect(await status(s)).toContain("Offer: ghost text");
  expect(s.jev.calls).toHaveLength(2); // status never calls the classifier
});

test("processAssistant ignores other roles", () => {
  expect(processAssistant({ role: "user", content: "<next>x</next>" }, 110)).toEqual({ suggestion: undefined, replacement: undefined });
});

test("ghostLines puts continuation lines under the cursor column, each the full width", () => {
  const CUR = "\x1b[7m \x1b[0m";
  const out = ghostLines(`  ${CUR}${" ".repeat(17)}`, "one \\\n  two", 20, (s) => s)!;
  expect(out).toHaveLength(2);
  expect(out[1]).toBe(`    two${" ".repeat(13)}`);
  for (const line of out) expect(visibleWidth(line)).toBe(20);
  expect(ghostLines("no cursor", "a\nb", 20, (s) => s)).toBeUndefined();
});
