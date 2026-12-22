import { expect, test } from "vitest";
import { stripVTControlCharacters as plain } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CopyModeView } from "../src/copy-mode/view.ts";
import { type Snapshot, findTranscript, renderBlocks, snapshotSession, snapshotTranscript } from "../src/copy-mode/snapshot.ts";
import { TRANSCRIPT_BLOCK, USER_WORDS_CHANNEL, transcriptCheckpoint } from "../src/transcript-contract.ts";
import { collectUserWords } from "../src/transcript-index.ts";

const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

function snap(lines: string[], blocks: Snapshot["blocks"] = [], scrollTop = 0, viewportHeight = 0): Snapshot {
  return { lines, plain: lines, blocks, scrollTop, viewportHeight, fallback: false };
}

function make(s: Snapshot, rows = 12, options = {}) {
  const copied: string[] = [];
  const inserted: string[] = [];
  let done: { row: number } | undefined | null = null;
  const view = new CopyModeView(s, theme, () => rows, {
    copy: async (t) => { copied.push(t); },
    insert: (t) => inserted.push(t),
    done: (r) => { done = r; },
    requestRender: () => undefined,
  }, options);
  const keys = (...ks: string[]) => { for (const k of ks) for (const ch of k.length > 1 && !k.startsWith("\x1b") && k !== "\r" ? [...k] : [k]) view.handleInput(ch); };
  return { view, keys, copied, inserted, done: () => done };
}

const transcript = Array.from({ length: 200 }, (_, i) => (i === 3 ? "NEEDLE early" : i === 150 ? "needle late https://x.io/a" : `filler ${i}`));

test("opens at Pi's scroll position with the cursor on the last visible line", () => {
  const { view } = make(snap(transcript, [], 100, 20));
  expect(view.top).toBe(100);
  expect(view.cursor.row).toBe(109);
});

test("incremental smartcase search, n/N with wrap, counter and history", async () => {
  const { view, keys } = make(snap(transcript, [], 100, 20));
  keys("/", "needle");
  expect(view.cursor.row).toBe(150);
  keys("\r");
  expect(view.render(80).at(-1)).toContain("[2/2]");
  keys("n");
  expect(view.cursor.row).toBe(3);
  expect(view.message).toContain("BOTTOM");
  keys("N");
  expect(view.cursor.row).toBe(150);
  keys("?", "NEEDLE", "\r");
  expect(view.cursor.row).toBe(3);
  // Up recalls the earlier search.
  keys("/", "\x1b[A");
  expect(view.render(80).at(-1)).toMatch(/^\/NEEDLE/);
  keys("\x1b");
  expect(view.mode).toBe("normal");
});

test("motions, counts, visual yank and yy", async () => {
  const { view, keys, copied } = make(snap(["alpha beta gamma", "second line", "third"]));
  keys("g", "g");
  expect(view.cursor).toEqual({ row: 0, col: 0 });
  keys("w", "w");
  expect(view.cursor).toEqual({ row: 0, col: 11 });
  keys("v", "e", "y");
  await Promise.resolve();
  expect(copied.at(-1)).toBe("gamma");
  keys("2", "y", "y");
  await Promise.resolve();
  expect(copied.at(-1)).toBe("alpha beta gamma\nsecond line");
  keys("G");
  expect(view.cursor.row).toBe(2);
  keys("V", "k", "y");
  await Promise.resolve();
  expect(copied.at(-1)).toBe("second line\nthird");
});

test("quote and insert into the editor, Enter jumps Pi to the spot, q closes", () => {
  const a = make(snap(["one", "two"]));
  a.keys("g", "g", "V", "j", ">");
  expect(a.inserted).toEqual(["> one\n> two\n\n"]);
  expect(a.done()).toBeUndefined();
  const b = make(snap(transcript, [], 100, 20));
  b.keys("\r");
  expect(b.done()).toEqual({ row: 103 });
  const c = make(snap(["x"]));
  c.keys("q");
  expect(c.done()).toBeUndefined();
});

test("presets, hints and block jumps", async () => {
  const lines = ["you: fix it", "ok", "$ npm test", "Error: boom", "fixed in src/a.ts:12 see https://x.io/a", "you: thanks"];
  const blocks: Snapshot["blocks"] = [
    { start: 0, end: 1, kind: "user", error: false },
    { start: 1, end: 2, kind: "assistant", error: false },
    { start: 2, end: 4, kind: "bash", error: true },
    { start: 4, end: 5, kind: "assistant", error: false },
    { start: 5, end: 6, kind: "user", error: false },
  ];
  const { view, keys, copied, inserted } = make(snap(lines, blocks));
  keys("g", "g", "]", "]");
  expect(view.cursor.row).toBe(5);
  keys("[", "e");
  expect(view.cursor.row).toBe(2);
  keys("g", "g", "]", "t");
  expect(view.cursor.row).toBe(2);
  keys("g", "u");
  expect(view.cursor).toEqual({ row: 4, col: 25 });
  keys("g", "f");
  expect(view.cursor.row).toBe(4);
  keys("f");
  expect(view.mode).toBe("hint");
  const screen = view.render(80).map((l) => plain(l)).join("\n");
  expect(screen).toContain("a");
  keys("a");
  await Promise.resolve();
  expect(copied.at(-1)).toBe("src/a.ts:12");
  keys("f", "S");
  expect(inserted.at(-1)).toBe("https://x.io/a");
});

test("renders within width at 46 and 120 columns", () => {
  const { view, keys } = make(snap(transcript.map((l) => `${l} ${"x".repeat(150)}`)), 20);
  keys("/", "filler", "\r", "v", "j");
  for (const w of [46, 120]) for (const line of view.render(w)) expect(visibleWidth(line)).toBeLessThanOrEqual(w);
});

test("snapshot renders the transcript document and records message blocks", () => {
  class Container { children: unknown[]; constructor(c: unknown[]) { this.children = c; } render(w: number): string[] { return this.children.flatMap((c: any) => c.render(w)); } }
  class UserMessageComponent { render() { return ["\x1b[1mhello\x1b[0m"]; } }
  class ToolExecutionComponent { result = { isError: true }; render() { return ["tool", "out"]; } }
  class Spacer { render() { return [""]; } }
  const doc = new Container([new Container([new Spacer()]), new Container([new UserMessageComponent(), new Spacer(), new ToolExecutionComponent()])]);
  const { lines, blocks } = renderBlocks(doc as never, 80);
  expect(lines).toEqual(["", "\x1b[1mhello\x1b[0m", "", "tool", "out"]);
  expect(blocks.map(({ start, end, kind, error }) => ({ start, end, kind, error }))).toEqual([
    { start: 0, end: 1, kind: "other", error: false }, { start: 1, end: 2, kind: "user", error: false },
    { start: 2, end: 3, kind: "other", error: false }, { start: 3, end: 5, kind: "tool", error: true },
  ]);
  let scrolled = -1;
  const view = { scrollTop: 2, viewportHeight: 3, child: doc, scrollTo: (r: number) => { scrolled = r; }, getContentWidth: (w: number) => w - 1, render: () => [] };
  const tui = { getPrimaryScrollView: () => view, currentLayout: { root: { component: view, rect: { width: 60 }, scrollContentLines: doc.render(59) } } };
  expect(findTranscript(tui)).toBe(view);
  const s = snapshotTranscript(tui, 80)!;
  expect(s.plain[1]).toBe("hello");
  s.scrollTo!(4);
  expect(scrolled).toBe(4);
  expect(snapshotTranscript({}, 80)).toBeUndefined();
  // Neither an arbitrary layout view nor terminal width substitutes for a resolved primary box.
  expect(findTranscript({ layoutRoot: { entries: [{ component: view }] } })).toBeUndefined();
  expect(snapshotTranscript({ getPrimaryScrollView: () => view }, 80)).toBeUndefined();
});

test("shared native, custom and grouped blocks remain copyable and retain bindings", async () => {
  class Container { constructor(public children: any[]) {} render(w: number): string[] { return this.children.flatMap(c => c.render(w)); } }
  class UserMessageComponent { text = "question"; render() { return ["question"]; } }
  class AssistantMessageComponent { lastMessage = { content: [{ type: "text", text: "answer" }], stopReason: "stop" }; render() { return ["answer"]; } }
  class ToolExecutionComponent {
    toolName = "ask"; toolCallId = "call"; args = {};
    result = { ...transcriptCheckpoint({ content: [], details: {} }, { id: "report", kind: "report" }), isError: true };
    render() { return ["tool response"]; }
  }
  class CustomMessageComponent { message = transcriptCheckpoint({ display: true, details: {} }, { id: "custom", kind: "report" }); render() { return ["custom output"]; } }
  const tool = new ToolExecutionComponent();
  const group = { [TRANSCRIPT_BLOCK]: () => ({ kind: "tool" as const, subjects: [tool] }), render: () => ["group output"] };
  const events = { emit: (channel: string, request: any) => {
    expect(channel).toBe(USER_WORDS_CHANNEL);
    request.register("ask", () => "human feedback");
  } };
  const doc = new Container([new UserMessageComponent(), new AssistantMessageComponent(), tool, new CustomMessageComponent(), group]);
  const indexed = renderBlocks(doc, 40, { userWords: collectUserWords(events) });
  expect(indexed.lines).toEqual(["question", "answer", "tool response", "custom output", "group output"]);
  expect(indexed.blocks.map(b => [b.kind, b.error, b.checkpoint?.kind])).toEqual([
    ["user", false, "prompt"], ["assistant", false, "response"], ["tool", true, "feedback"],
    ["other", false, "report"], ["tool", true, "feedback"],
  ]);
  const { keys, view, copied } = make(snap(indexed.lines, indexed.blocks));
  keys("g", "g", "]", "m");
  expect(view.cursor.row).toBe(1);
  keys("]", "t");
  expect(view.cursor.row).toBe(2);
  keys("j", "y", "y", "j", "y", "y");
  await Promise.resolve();
  expect(copied).toEqual(["custom output", "group output"]);
});

test("frozen scroll-back rejects changed view, document, layout width, content width or lines", () => {
  let text = "first";
  const doc = { render: (width: number) => [`${text} ${width}`] };
  let contentOffset = 1;
  const calls: unknown[] = [];
  const view = { children: [doc], scrollTop: 0, viewportHeight: 5, getContentWidth: (width: number) => width - contentOffset,
    scrollTo: (...args: unknown[]) => calls.push(args) };
  let primary = view;
  const box = { component: view, rect: { width: 40 }, scrollContentLines: doc.render(39) };
  const tui = { getPrimaryScrollView: () => primary, currentLayout: { root: box }, requestRender: () => calls.push("render") };
  const capture = () => snapshotTranscript(tui, 1000)!;
  const valid = capture();
  expect(valid.lines).toEqual(["first 39"]);
  valid.scrollTo!(0);
  expect(calls).toEqual([[0, { disableFollow: true }], "render"]);
  calls.length = 0;
  const changedView = capture(); primary = { ...view }; changedView.scrollTo!(0); primary = view;
  const changedDoc = capture(); view.children[0] = { render: doc.render }; changedDoc.scrollTo!(0); view.children[0] = doc;
  const changedBox = capture(); box.rect.width++; changedBox.scrollTo!(0); box.rect.width--;
  const changedWidth = capture(); contentOffset++; changedWidth.scrollTo!(0); contentOffset--;
  const changedLines = capture(); text = "other"; changedLines.scrollTo!(0);
  expect(calls).toEqual([]);
});

test("session fallback", () => {
  const s = snapshotSession([
    { type: "message", message: { role: "user", content: "hi there" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
    { type: "message", message: { role: "toolResult", toolName: "bash", isError: true, content: "boom" } },
  ], 80);
  expect(s.fallback).toBe(true);
  expect(s.plain).toEqual(["> hi there", "", "hello", "", "[bash]", "boom", ""]);
  expect(s.blocks.map((b) => [b.kind, b.error])).toEqual([["user", false], ["assistant", false], ["tool", true]]);
});

// --- Lines a wrap split ---------------------------------------------------------------------

/** Rows with their wraps: a row starting with `~` continues the one above, `~~` after a space. */
function wrapped(rows: string[], scrollTop = 0, viewportHeight = 0): Snapshot {
  const plainRows = rows.map((r) => r.replace(/^~+/, "  "));
  const joins = (row: number) => {
    const mark = /^~+/.exec(rows[row + 1] ?? "")?.[0];
    return mark ? { gap: mark.length > 1 ? " " : "", skip: 2 } : undefined;
  };
  return { ...snap(plainRows, [], scrollTop, viewportHeight), joins };
}
const WRAPPED = ["first line", "see src/deep/", "~path/file.ts:12 and", "~~more words", "last line"];
const settle = () => Promise.resolve();

test("j, k and arrows count screen rows; 0, ^ and $ reach the ends of the whole line", () => {
  const { view, keys } = make(wrapped(WRAPPED));
  keys("g", "g", "j", "j");
  expect(view.cursor.row).toBe(2);
  keys("$");
  expect(view.cursor).toEqual({ row: 3, col: 11 });
  view.handleInput("\x1b[A");
  expect(view.cursor.row).toBe(2);
  keys("0");
  expect(view.cursor).toEqual({ row: 1, col: 0 });
  keys("j", "^");
  expect(view.cursor).toEqual({ row: 1, col: 0 });
  keys("2", "j");
  expect(view.cursor.row).toBe(3);
});

test("whole-line yanks, inserts and quotes take every row of the line, from any of them", async () => {
  const whole = "see src/deep/path/file.ts:12 and more words";
  const at = (row: number) => { const m = make(wrapped(WRAPPED)); m.keys("g", "g", `${row}j`); return m; };
  for (const [keys, want] of [
    [["y", "y"], whole], [["Y"], whole], [["2", "Y"], `${whole}\nlast line`], [["2", "y", "y"], `${whole}\nlast line`],
    [["9", "Y"], `${whole}\nlast line`], [["V", "y"], whole], [["V", "j", "y"], whole], [["V", "k", "k", "o", "y"], `first line\n${whole}`],
  ] as const) {
    const m = at(2);
    m.keys(...keys);
    await settle();
    expect(m.copied, keys.join(" ")).toEqual([want]);
  }
  const insert = at(3); insert.keys("I"); expect(insert.inserted).toEqual([whole]);
  const quoted = at(2); quoted.keys(">"); expect(quoted.inserted).toEqual([`> ${whole}\n\n`]);
  // Character-wise stays partial.
  const part = at(2); part.keys("l", "l", "v", "l", "l", "l", "y"); await settle(); expect(part.copied).toEqual(["path"]);
});

test("V highlights the whole line and o swaps its ends", () => {
  const { view, keys } = make(wrapped(WRAPPED));
  keys("g", "g", "j", "j", "V");
  const lit = view.render(80).map((l) => l.includes("\x1b[30;46m"));
  expect(lit.slice(1, 6)).toEqual([false, true, true, true, false]);
  keys("j", "o");
  expect(view.cursor.row).toBe(2);
});

test("word motions and * see one word where a wrap split it", () => {
  const { view, keys } = make(wrapped(["alpha beta", "~gamma delta", "betagamma"]));
  keys("g", "g", "w");
  expect(view.cursor).toEqual({ row: 0, col: 6 });
  keys("e");
  expect(view.cursor).toEqual({ row: 1, col: 6 });
  keys("w");
  expect(view.cursor).toEqual({ row: 1, col: 8 });
  keys("b");
  expect(view.cursor).toEqual({ row: 0, col: 6 });
  keys("*");
  expect(view.cursor).toEqual({ row: 2, col: 0 });
  keys("#");
  expect(view.cursor).toEqual({ row: 0, col: 6 });
  keys("W");
  expect(view.cursor).toEqual({ row: 1, col: 8 });
  keys("B", "E");
  expect(view.cursor).toEqual({ row: 1, col: 6 });
});

test("a search finds text across a wrap once, lights all of it and never crosses a line break", () => {
  const { view, keys } = make(wrapped(WRAPPED));
  keys("g", "g", "/", "deep/path", "\r");
  expect(view.cursor).toEqual({ row: 1, col: 8 });
  const screen = view.render(80);
  expect(screen.at(-1)).toContain("[1/1]");
  expect(screen[2]).toContain("\x1b[30;43meep/\x1b[39;49m");
  expect(screen[3]).toContain("\x1b[30;43mpath\x1b[39;49m");
  keys("/", "and more", "\r");
  expect(view.cursor).toEqual({ row: 2, col: 18 });
  keys("?", "path/file", "\r");
  expect(view.cursor).toEqual({ row: 2, col: 2 });
  keys("/", "words.last", "\r");
  expect(view.message).toContain("not found");
  // A match starting in the space a wrap dropped lands on the character after it, and moves on.
  keys("g", "g", "/", " more|last", "\r");
  expect(view.cursor).toEqual({ row: 3, col: 2 });
  keys("n");
  expect(view.cursor.row).toBe(4);
  keys("N", "N");
  expect(view.cursor.row).toBe(4);
});

test("presets match across a wrap", () => {
  const rows = ["go https://x.io/some", "~thing?a=1 ok", "commit 3f9a2", "~c1d9e", "it said Err", "~or: boom", "in src/a", "~b.ts"];
  for (const [key, row, col] of [["u", 0, 3], ["f", 6, 3], ["h", 2, 7], ["e", 4, 0]] as const) {
    const { view, keys } = make(wrapped(rows), 20);
    keys("g", "g", "g", key);
    if (key === "e") { expect(view.message).toContain("errors"); expect(view.cursor.row).toBe(4); }
    else if (key === "f") { keys("G", "N"); expect(view.cursor).toEqual({ row, col }); }
    else expect(view.cursor).toEqual({ row, col });
  }
});

test("a hint copies all of what it labels, ends off screen included", async () => {
  const rows = ["https://x.io/a/very/", "~long/address/that/", "~goes/on/and/on", "tail"];
  const m = make(wrapped(rows, 1, 2), 5);
  m.view.top = 1;
  m.keys("f");
  const screen = m.view.render(60).map((l) => plain(l));
  expect(screen[1]).toBe("  aong/address/that/");
  expect(screen[2]).toBe("  goes/on/and/on");
  m.keys("a");
  await settle();
  expect(m.copied).toEqual(["https://x.io/a/very/long/address/that/goes/on/and/on"]);
});

test("a copy of the same text above the screen does not take its label", async () => {
  const m = make(snap(["src/a.ts", "x", "y", "src/a.ts"], [], 1, 3), 5);
  m.keys("f", "a");
  await settle();
  expect(m.copied).toEqual(["src/a.ts"]);
});

test("two-letter hints: Shift on either letter inserts, and a piece too narrow gets no label", () => {
  const rows = Array.from({ length: 30 }, (_, i) => `dir${i}/file${i}`);
  for (const typed of ["aS", "As", "AS"]) {
    const m = make(snap(rows), 40);
    m.keys("g", "g", "f", typed);
    expect(m.inserted, typed).toEqual(["dir1/file1"]);
  }
  const narrow = make({ ...snap(["/", "  bb", ...rows], [], 0, 1), joins: (row) => row === 0 ? { gap: "", skip: 2 } : undefined }, 40);
  narrow.keys("g", "g", "f");
  const screen = narrow.view.render(60).map((l) => plain(l));
  expect(screen.slice(1, 3)).toEqual(["/", "  aa"]);
});

test("wide and combined characters move, highlight and draw whole", async () => {
  const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
  const { view, keys, copied } = make(snap([`\u65e5\u672c cafe\u0301 ${family}!`, "0123456789012"]));
  keys("g", "g", "l");
  expect(view.cursor.col).toBe(1);
  keys("j");
  expect(view.cursor.col).toBe(2);
  keys("k", "w", "w", "w");
  expect(view.cursor.col).toBe(9);
  keys("v", "y");
  await settle();
  expect(copied).toEqual([family]);
  keys("l", "h");
  expect(view.cursor.col).toBe(9);
  const row = view.render(80)[1]!;
  expect(row).toContain(`\x1b[7m${family}\x1b[27m`);
  expect(visibleWidth(row)).toBe(13);
});

test("a resize redraws the frozen rows without rewrapping them", () => {
  const { view, keys } = make(wrapped(WRAPPED));
  keys("g", "g", "j", "V");
  for (const width of [12, 46, 120]) {
    const lines = view.render(width);
    expect(lines).toHaveLength(12);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  }
  expect(view.cursor.row).toBe(1);
});
