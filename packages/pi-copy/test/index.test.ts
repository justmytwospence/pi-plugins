import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { expect, test, vi } from "vitest";
import piCopy, { DEFAULT_CONFIG } from "../src/index.ts";
import { harness, userEntry } from "./harness.ts";
import { USER_WORDS_CHANNEL } from "../src/transcript-contract.ts";

function setup(mode: string, branch: unknown[]) {
  const h = harness();
  piCopy(h.pi);
  const ctx = h.ctx({ mode, sessionManager: { getBranch: () => branch } });
  ctx.ui.custom = async () => {
    h.events.push({ channel: "ui.custom", data: undefined });
    return undefined;
  };
  return { h, ctx };
}

test("the open /yank picker holds herdr:blocked", async () => {
  const { h, ctx } = setup("tui", [userEntry("Run npm test in packages/app")]);
  await h.commands.get("yank").handler("", ctx);
  expect(h.events.filter((e) => e.channel !== "pifi.remote-ui.v1")).toEqual([
    { channel: "herdr:blocked", data: { active: true, label: "Yank picker" } },
    { channel: "ui.custom", data: undefined },
    { channel: "herdr:blocked", data: { active: false } },
  ]);
});

test("copy mode discovers user words at each live capture without invoking the picker", async () => {
  const h = harness();
  piCopy(h.pi);
  let registrations = 0;
  h.pi.events.on(USER_WORDS_CHANNEL, (request: any) => {
    registrations++;
    request.register("ask", () => "actual words");
  });
  class ToolExecutionComponent {
    toolName = "ask"; toolCallId = "1"; args = {}; result = { content: [] };
    render() { return ["answer"]; }
  }
  const doc = new ToolExecutionComponent();
  const view = { children: [doc], scrollTop: 0, viewportHeight: 4, getContentWidth: (width: number) => width, scrollTo: () => {} };
  const tui = { getPrimaryScrollView: () => view, currentLayout: { root: { component: view, rect: { width: 42 }, scrollContentLines: doc.render() } },
    terminal: { columns: 120, rows: 24 }, requestRender: () => {} };
  const ctx = h.ctx();
  ctx.ui.custom = async (factory: any) => {
    const copyView = factory(tui, {}, {}, () => {});
    expect(copyView.snap.blocks[0].checkpoint.kind).toBe("feedback");
  };
  await h.commands.get("copy-mode").handler("", ctx);
  await h.commands.get("copy-mode").handler("", ctx);
  expect(registrations).toBe(2);
  expect(h.entries).toEqual([]);
});

test("no picker, no hold: outside the terminal UI or with nothing to copy", async () => {
  const rpc = setup("rpc", [userEntry("Run npm test")]);
  await rpc.h.commands.get("yank").handler("", rpc.ctx);
  expect(rpc.h.events).toEqual([]);
  expect(rpc.ctx.ui.notes).toEqual([{ message: "/yank needs the interactive terminal UI.", type: "warning" }]);

  const empty = setup("tui", []);
  await empty.h.commands.get("yank").handler("", empty.ctx);
  expect(empty.h.events).toEqual([]);
  expect(empty.ctx.ui.notes[0]?.message).toBe("Nothing to copy yet.");
});

test("the mouse selection patch follows the session, the terminal UI and its setting", async () => {
  const native = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "getActiveSelectionText")!.value;
  const patched = () => Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "getActiveSelectionText")!.value !== native;
  const dir = mkdtempSync(path.join(tmpdir(), "pi-copy-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  try {
    expect(DEFAULT_CONFIG.nativeSelection).toBe(true);
    const h = harness();
    piCopy(h.pi);
    const ctx = h.ctx();
    ctx.ui.setWidget = (_key: string, factory?: (tui: unknown) => unknown) => { factory?.({}); };
    expect(patched()).toBe(false);
    await h.emit("session_start", {}, { ...ctx, mode: "rpc" });
    expect(patched()).toBe(false);
    await h.emit("session_start", {}, ctx);
    await h.emit("session_start", {}, ctx);
    expect(patched()).toBe(true);
    await h.emit("session_shutdown", {}, ctx);
    expect(patched()).toBe(false);
    writeFileSync(path.join(dir, "copy.json"), JSON.stringify({ nativeSelection: false }));
    await h.emit("session_start", {}, ctx);
    expect(patched()).toBe(false);
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});

/** `/paste-unwrap` with Pi's editor dialogs answered in turn: text, undefined (Esc) or a function. */
function paste(...answers: (string | undefined | ((prefill?: string) => unknown))[]) {
  const { h, ctx } = setup("tui", [userEntry("Run npm test")]);
  const state = { draft: "my draft", dialogs: [] as (string | undefined)[][], pasted: [] as string[] };
  Object.assign(ctx.ui, {
    getEditorText: () => state.draft,
    pasteToEditor: (text: string) => { state.pasted.push(text); },
    editor: async (title: string, prefill?: string) => {
      state.dialogs.push([title, prefill]);
      const answer = answers.shift();
      return typeof answer === "function" ? await answer(prefill) : answer;
    },
  });
  const run = (args = "") => h.commands.get("paste-unwrap").handler(args, ctx);
  return { h, ctx, state, run };
}
const accept = (prefill?: string) => prefill;

test("/paste-unwrap previews the repaired text and inserts what is accepted, once", async () => {
  const p = paste("one\ntwo", accept);
  await p.run();
  expect(p.state.dialogs).toEqual([["Paste text · Enter previews · Esc cancels", undefined], ["Preview: prose · Enter inserts · Esc cancels", "one two"]]);
  expect(p.state.pasted).toEqual(["one two"]);
  // Nothing is sent, stored, ranked or announced.
  expect([p.h.messages, p.h.entries, p.h.events, p.ctx.ui.notes]).toEqual([[], [], [], []]);
  for (const [mode, text, want] of [["token", "https://x.io/\n a", "https://x.io/a"], [" command ", "ls \\\n-la", "ls -la"], ["prose", "a\r\nb", "a b"]] as const) {
    const q = paste(text, accept);
    await q.run(mode);
    expect(q.state.pasted).toEqual([want]);
  }
  const edited = paste("const a = 1;\nconst b = 2;", () => "const a = 1;\nconst b = 2;");
  await edited.run();
  expect(edited.state.pasted).toEqual(["const a = 1;\nconst b = 2;"]);
});

test("/paste-unwrap inserts nothing when cancelled, empty, unsafe, or when the draft moved on", async () => {
  for (const answers of [[undefined], ["  \n"], ["a\nb", undefined], ["a\nb", " "]]) {
    const p = paste(...answers);
    await p.run();
    expect(p.state.pasted).toEqual([]);
    expect(p.ctx.ui.notes).toEqual([]);
  }
  for (const answers of [["a\x1b[31mb"], ["ok", () => "a\x07b"], ["\x9b2J"]]) {
    const p = paste(...answers);
    await p.run();
    expect(p.state.pasted).toEqual([]);
    expect(p.ctx.ui.notes).toEqual([{ message: "Paste contains unsupported control characters.", type: "warning" }]);
  }
  const tabs = paste("a\n\tb", accept); await tabs.run(); expect(tabs.state.pasted).toEqual(["a\n\tb"]);
  const moved = paste("a\nb", (text) => { moved.state.draft = "typed since"; return text; });
  await moved.run();
  expect(moved.state.pasted).toEqual([]);
  expect(moved.ctx.ui.notes).toEqual([{ message: "Draft changed; paste not inserted.", type: "warning" }]);
  const broken = paste(() => { throw new Error("secret text"); }, "again", accept);
  await broken.run();
  expect(broken.ctx.ui.notes).toEqual([{ message: "Paste preview unavailable.", type: "warning" }]);
  await broken.run();
  expect(broken.state.pasted).toEqual(["again"]);
});

test("/paste-unwrap checks its mode and its terminal, runs once at a time and ends with its session", async () => {
  const usage = paste();
  await usage.run("everything");
  expect(usage.ctx.ui.notes).toEqual([{ message: "Usage: /paste-unwrap [prose|token|command]", type: "warning" }]);
  const rpc = paste("x");
  await rpc.h.commands.get("paste-unwrap").handler("", { ...rpc.ctx, mode: "rpc" });
  expect(rpc.ctx.ui.notes).toEqual([{ message: "/paste-unwrap needs the interactive terminal UI.", type: "warning" }]);
  expect([...usage.state.dialogs, ...rpc.state.dialogs]).toEqual([]);

  let finish!: (text: string) => void;
  const p = paste("a\nb", () => new Promise((resolve) => { finish = resolve as never; }), "c\nd", accept);
  const first = p.run();
  await vi.waitFor(() => expect(p.state.dialogs).toHaveLength(2));
  await p.run();
  expect(p.state.dialogs).toHaveLength(2);
  await p.h.emit("session_shutdown", {}, p.ctx);
  await p.h.emit("session_start", {}, p.ctx);
  // The next session is not held up by the abandoned preview, whose answer goes nowhere.
  await p.run();
  finish("late");
  await first;
  expect(p.state.pasted).toEqual(["c d"]);
});
