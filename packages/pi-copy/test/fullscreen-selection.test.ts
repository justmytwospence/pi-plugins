// Real mouse input through Pi's own fullscreen renderer: what reaches the clipboard callback.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Box, type Component, Container, HStack, Markdown, type MarkdownTheme, MouseRegion, ScrollView, type Terminal, Text, TuiAltScreen, VStack, getCapabilities, setCapabilities, stripTerminalSequences } from "@earendil-works/pi-tui";
import { AssistantMessageComponent, UserMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { installSelection } from "../src/fullscreen-selection.ts";

const id = (s: string) => s;
const selected = (tui: unknown) => (tui as { getActiveSelectionText(): string | undefined }).getActiveSelectionText();
const theme: MarkdownTheme = {
  heading: id, link: (s) => `\x1b[4m${s}\x1b[24m`, linkUrl: id, code: id, codeBlock: id, codeBlockBorder: id, quote: id, quoteBorder: id,
  hr: id, listBullet: id, bold: id, italic: id, strikethrough: id, underline: id,
};
const STATE = Symbol.for("pi-copy.fullscreen-selection.v1");
const PROTO = TuiAltScreen.prototype as unknown as Record<PropertyKey, any>;
const NATIVE = Object.fromEntries(["getActiveSelectionText", "getLineSelection", "getWordSelection", "getClickCount", "applySelection", "handleSelectionMouseEvent", "updateSelectionFocus", "resetTextSelection"].map((k) => [k, PROTO[k]]));

const PROSE = "A paragraph that is long enough to wrap several times over a narrow pane.";
const URL = "https://example.com/a/very/long/path/that/cannot/fit/on/one/row?at=all";
const FILE = "packages/some-package/src/deeply/nested/directory/file.ts:42";

type Tui = TuiAltScreen & Record<string, any>;
const cleanups: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); vi.useRealTimers(); });

function screen(document: Component, options: { columns?: number; rows?: number; copyOnSelect?: boolean; root?: (view: ScrollView) => Component; copy?: (text: string) => Promise<boolean | string>; openUrl?: (url: string) => void } = {}) {
  let input: ((data: string) => void) | undefined;
  const terminal = {
    columns: options.columns ?? 32, rows: options.rows ?? 24, kittyProtocolActive: false,
    start(onInput: (data: string) => void) { input = onInput; }, stop() {}, async drainInput() {},
    write() {}, moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const copied: string[] = [];
  const view = new ScrollView(document, { primary: true, scrollbar: "hidden" });
  const tui = new TuiAltScreen(terminal as unknown as Terminal, false, undefined, {
    copyOnSelect: options.copyOnSelect ?? true, openUrl: options.openUrl,
    copySelection: options.copy ?? (async (text: string) => { copied.push(text); return true; }),
  }) as Tui;
  tui.setLayoutRoot(options.root?.(view) ?? new VStack([{ component: view, basis: 0, grow: 1 }]));
  tui.start();
  tui.renderNow();
  cleanups.push(() => tui.stop({ preserveScreen: true }));
  const send = (button: number, x: number, y: number, end = "M") => { input!(`\x1b[<${button};${x + 1};${y + 1}${end}`); tui.renderNow(); };
  const rows = () => (tui.getScreenLines() as string[]).map((l) => stripTerminalSequences(l).trimEnd());
  return {
    tui, terminal, view, copied, send, rows,
    /** Cell of some text on screen (ASCII before it). */
    find(text: string, at = 0): [number, number] {
      const y = rows().findIndex((l) => l.includes(text));
      expect(y, `on screen: ${text}`).toBeGreaterThanOrEqual(0);
      return [rows()[y]!.indexOf(text) + at, y];
    },
    drag(from: [number, number], to: [number, number]) { send(0, ...from); send(32, ...to); send(0, ...to, "m"); },
    click([x, y]: [number, number], times = 1) {
      vi.advanceTimersByTime(1000);
      for (let i = 0; i < times; i++) { send(0, x, y); send(0, x, y, "m"); }
    },
  };
}
const ui = (tui: () => unknown) => ({ setWidget: (_key: string, factory?: (tui: unknown, theme: unknown) => unknown) => { factory?.(tui(), {}); } }) as never;
function install(tui: unknown) {
  const release = installSelection(ui(() => tui));
  cleanups.push(release);
  return release;
}
function document(...children: Component[]) { const doc = new Container(); for (const c of children) doc.addChild(c); return doc; }
const md = (text: string) => new Markdown(text, 1, 0, theme);

test("a drag copies wrapped lines whole, in either direction, keeping real breaks", () => {
  const s = screen(document(md(`${PROSE}\n\nSecond paragraph.\n\n- ${PROSE}\n- short`), md(`\`\`\`\n${URL}\n  indented\n\`\`\``)));
  install(s.tui);
  const from = s.find("A paragraph"), to = s.find("indented", 7);
  s.drag(from, to);
  const want = `${PROSE}\n\n Second paragraph.\n\n - ${PROSE}\n - short\n \`\`\`\n   ${URL}\n     indented`;
  expect(s.copied).toEqual([want]);
  s.drag(to, from);
  expect(s.copied).toEqual([want, want]);
  // Partial at both ends, and within one row exactly what Pi copies.
  s.drag(s.find("paragraph that"), s.find("several", 6));
  expect(s.copied.at(-1)).toBe("paragraph that is long enough to wrap several");
  s.drag(s.find("paragraph that"), s.find("paragraph that", 8));
  expect(s.copied.at(-1)).toBe("paragraph");
});

test("the same selection copies the same text at every width", () => {
  for (const columns of [14, 20, 32, 46, 80, 120]) {
    const s = screen(document(md(`${PROSE}\n\nend`)), { columns });
    const release = install(s.tui);
    s.drag([1, 0], s.find("end", 2));
    expect(s.copied, String(columns)).toEqual([`${PROSE}\n\n end`]);
    release();
  }
});

test("a drag that scrolls past the screen copies everything it covered", () => {
  const s = screen(document(md(`start ${PROSE}`), new Text(Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n"), 0, 0)), { rows: 6 });
  install(s.tui);
  s.send(0, 1, 0);
  s.send(32, 4, 5);
  vi.advanceTimersByTime(50 * 5);
  s.tui.renderNow();
  expect(s.view.scrollTop).toBeGreaterThan(0);
  s.send(0, 4, 5, "m");
  expect(s.copied[0]).toMatch(new RegExp(`^start ${PROSE.replace(".", "\\.")}\nrow 0\nrow 1\n`));
});

test("a double click takes the whole URL, path or word a wrap split, from either side", () => {
  const word = "supercalifragilisticexpialidocious_and_more";
  const s = screen(document(md(URL), md(FILE), md(word)));
  install(s.tui);
  for (const [text, first, later] of [[URL, "https", "cannot"], [FILE, "some", "file.ts"], [word, "super", "and_more"]] as const) {
    for (const piece of [first, later]) {
      s.click(s.find(piece, 1), 2);
      expect(s.copied.at(-1), piece).toBe(text);
    }
  }
  // An unsplit word stays Pi's.
  const one = screen(document(md(PROSE)));
  install(one.tui);
  one.click(one.find("paragraph", 2), 2);
  expect(one.copied).toEqual(["paragraph"]);
});

test("a triple click takes the whole line, a fourth starts over", () => {
  const s = screen(document(md(`${PROSE}\n\nafter`)));
  install(s.tui);
  const later = s.find("several", 1);
  s.click(later, 3);
  expect(s.copied.at(-1)).toBe(` ${PROSE}`);
  const word = s.copied.at(-2);
  expect(word).toBe("several");
  s.copied.length = 0;
  s.click(s.find("over", 1), 1);
  expect(s.copied).toEqual([]);
  // Clicks on a split word keep counting: word, then line.
  const url = screen(document(md(URL)));
  install(url.tui);
  url.click(url.find("cannot", 1), 3);
  expect(url.copied).toEqual([URL, ` ${URL}`]);
});

test("dragging on from a double or triple click extends by whole words and lines", () => {
  const s = screen(document(md(`go ${URL} now\n\nnext line`)));
  install(s.tui);
  const at = s.find("https", 1);
  s.send(0, ...at); s.send(0, ...at, "m"); s.send(0, ...at);
  s.send(32, ...s.find("next", 1)); s.send(0, ...s.find("next", 1), "m");
  expect(s.copied.at(-1)).toBe(`${URL} now\n\n next`);
  vi.advanceTimersByTime(1000);
  const line = s.find("next", 1);
  s.send(0, ...line); s.send(0, ...line, "m"); s.send(0, ...line); s.send(0, ...line, "m"); s.send(0, ...line);
  s.send(32, ...at); s.send(0, ...at, "m");
  expect(s.copied.at(-1)).toBe(` go ${URL} now\n\n next line`);
});

test("wide and combined characters keep their place", () => {
  const text = "\u65e5\u672c\u8a9e\u306e\u6587\u7ae0 cafe\u0301 \u{1F468}\u200d\u{1F469}\u200d\u{1F467} and https://example.com/\u65e5\u672c/wrapped/twice ok";
  for (const columns of [16, 21, 30]) {
    const s = screen(document(md(text)), { columns });
    const release = install(s.tui);
    s.drag([1, 0], s.find("ok", 1));
    expect(s.copied.at(-1)).toBe(text);
    s.click([4, s.rows().findIndex((r) => r.includes("wrapp") || r.includes("rapped"))], 2);
    expect(s.copied.at(-1)).toBe("https://example.com/\u65e5\u672c/wrapped/twice");
    release();
  }
});

test("links, clickable components and empty clicks are Pi's", () => {
  const openUrl = vi.fn(), clicked = vi.fn();
  const s = screen(document(
    new Text(`\x1b]8;;https://x.io/target\x1b\\${"linked words ".repeat(5)}\x1b]8;;\x1b\\`, 0, 0),
    new MouseRegion(new Text("a tool card", 0, 0), (e) => { if (e.type === "click") clicked(); return e.type === "click" ? { render: true } as never : undefined; }),
    md(PROSE)), { openUrl });
  install(s.tui);
  s.click(s.find("linked", 2));
  expect(openUrl).toHaveBeenCalledWith("https://x.io/target");
  s.click(s.find("tool card", 2));
  expect(clicked).toHaveBeenCalledTimes(1);
  s.click(s.find("several", 2));
  expect(s.copied).toEqual([]);
});

test("copy on select, the explicit copy and a failing clipboard stay Pi's", async () => {
  const off = screen(document(md(PROSE)), { copyOnSelect: false });
  install(off.tui);
  off.drag([1, 0], off.find("pane.", 4));
  expect(off.copied).toEqual([]);
  expect(off.tui.hasActiveSelection()).toBe(true);
  await expect(off.tui.copyActiveSelectionToClipboard()).resolves.toBe(true);
  expect(off.copied).toEqual([PROSE]);
  const failing = screen(document(md(PROSE)), { copyOnSelect: false, copy: async () => "no clipboard" });
  install(failing.tui);
  failing.drag([1, 0], failing.find("pane.", 4));
  await expect(failing.tui.copyActiveSelectionToClipboard()).resolves.toBe(false);
});

test("a new width drops the selection; a new height or scrolling keeps it", () => {
  const s = screen(document(md(`${PROSE}\n\n${PROSE}`)), { copyOnSelect: false });
  install(s.tui);
  s.drag([1, 0], s.find("pane.", 4));
  const text = selected(s.tui);
  expect(text).toBe(PROSE);
  s.terminal.rows = 5; s.tui.renderNow();
  s.view.scrollTo(2); s.tui.renderNow();
  expect(selected(s.tui)).toBe(text);
  s.terminal.columns = 50; s.tui.renderNow();
  expect(s.tui.hasActiveSelection()).toBe(false);
  // And a selection made at the new width is its own.
  s.view.scrollTo(0); s.tui.renderNow();
  s.drag([1, 0], [5, 1]);
  expect(s.tui.hasActiveSelection()).toBe(true);
});

test("text that moved on since the frame keeps the breaks it can no longer prove", () => {
  const streaming = md(PROSE), above = md(PROSE);
  const s = screen(document(above, streaming), { copyOnSelect: false });
  install(s.tui);
  s.send(0, 1, 0); s.send(32, 20, s.rows().filter(Boolean).length - 1);
  // The frame still shows the old text; the message below has changed under it.
  streaming.setText("Completely different words that also happen to wrap onto the same number of rows!");
  const text = selected(s.tui)!;
  expect(text.startsWith(`${PROSE}\n`)).toBe(true);
  expect(text.split("\n").length).toBeGreaterThan(2);
});

test("other panels, dialogs and drawn layouts get Pi's rows", () => {
  const side = new ScrollView(md(PROSE), { scrollbar: "hidden" });
  const boxed = new Box(1, 0);
  boxed.addChild(new Text(PROSE, 0, 0));
  const s = screen(document(boxed), { columns: 64, root: (view) => new HStack([{ component: view, basis: 0, grow: 1 }, { component: side, basis: 0, grow: 1 }]) });
  install(s.tui);
  s.drag([1, 0], [28, 1]);
  expect(s.copied.at(-1)).toContain("\n");
  s.drag([33, 0], [60, 1]);
  expect(s.copied.at(-1)).toContain("\n");
  s.tui.showOverlay(new Text(PROSE, 0, 0), { width: 30, anchor: "top-left" });
  s.tui.renderNow();
  s.drag([0, 0], [20, 1]);
  expect(s.copied.at(-1)).toContain("\n");
});

test("nothing is read while nothing is selected, nor on a single click or a plain drag", () => {
  const count = (installed: boolean) => {
    const doc = document(md(PROSE));
    const s = screen(doc);
    const release = installed ? install(s.tui) : () => undefined;
    const render = vi.spyOn(doc, "render");
    s.view.scrollTo(0); s.tui.renderNow(); s.tui.renderNow();
    s.click(s.find("several"));
    s.send(0, 1, 0); s.send(32, 9, 1); s.send(32, 9, 2);
    const before = render.mock.calls.length;
    s.send(0, 9, 2, "m");
    release();
    expect(s.copied).toHaveLength(1);
    return { before, release: render.mock.calls.length - before };
  };
  const native = count(false), ours = count(true);
  expect(ours.before).toBe(native.before);
  expect(ours.release).toBe(native.release + 1);
});

test("installing and releasing restores Pi, whoever goes first", () => {
  const a = screen(document(md(PROSE))), b = screen(document(md(PROSE)));
  const first = install(a.tui), second = install(b.tui);
  const whole = (s: typeof a) => { s.drag([1, 0], s.find("pane.", 4)); return s.copied.at(-1) === PROSE; };
  expect([whole(a), whole(b)]).toEqual([true, true]);
  first(); first();
  expect([whole(a), whole(b)]).toEqual([false, true]);
  second();
  expect(whole(b)).toBe(false);
  for (const [name, fn] of Object.entries(NATIVE)) expect(PROTO[name], name).toBe(fn);
  expect(PROTO[STATE]).toBeUndefined();
});

test("a later wrapper survives the release and gets Pi's answers through ours", () => {
  const s = screen(document(md(PROSE)));
  const release = install(s.tui);
  const ours = PROTO.getActiveSelectionText;
  const later = function (this: unknown) { return ours.call(this); };
  PROTO.getActiveSelectionText = later;
  try {
    release();
    expect(PROTO.getActiveSelectionText).toBe(later);
    s.drag([1, 0], s.find("pane.", 4));
    expect(s.copied.at(-1)!.split("\n").length).toBeGreaterThan(1);
  } finally { PROTO.getActiveSelectionText = NATIVE.getActiveSelectionText; }
});

test("a Pi without the methods, or without a TUI to read, is left alone", () => {
  const saved = PROTO.resetTextSelection;
  delete PROTO.resetTextSelection;
  try {
    installSelection(ui(() => ({})))();
    expect(PROTO.getActiveSelectionText).toBe(NATIVE.getActiveSelectionText);
  } finally { PROTO.resetTextSelection = saved; }
  const focus = PROTO.updateSelectionFocus;
  delete PROTO.updateSelectionFocus;
  try {
    installSelection(ui(() => ({})))();
    expect(PROTO.getActiveSelectionText).toBe(NATIVE.getActiveSelectionText);
  } finally { PROTO.updateSelectionFocus = focus; }
  installSelection(ui(() => undefined))();
  installSelection({ setWidget() { throw new Error("no widgets"); } } as never)();
  installSelection({} as never)();
  expect(PROTO[STATE]).toBeUndefined();
});

test("a renderer swapped in behind Pi's reference is covered, the old one is not", () => {
  const a = screen(document(md(PROSE))), b = screen(document(md(PROSE)));
  let live: Tui = a.tui;
  const reference = new Proxy({}, { get: (_t, key) => { const value = Reflect.get(live, key, live); return typeof value === "function" ? value.bind(live) : value; } });
  install(reference);
  live = b.tui;
  b.drag([1, 0], b.find("pane.", 4));
  expect(b.copied).toEqual([PROSE]);
  a.drag([1, 0], a.find("pane.", 4));
  expect(a.copied[0]).toContain("\n");
});

// Real messages: repeated clicks copy their Markdown source.
initTheme("dark", false);
const user = (text: string) => new UserMessageComponent(text, theme);
const assistant = (...texts: string[]) => new AssistantMessageComponent({ role: "assistant", content: texts.map((text) => ({ type: "text", text })), stopReason: "stop", timestamp: 0 } as never, false, theme);
const CODE = "if (ok) {\n\n  run();\n}";
const REPLY = `${PROSE}\nhard **break**\n\n\`\`\`ts\n${CODE}\n\`\`\`\n\nlast words`;

test("double click copies a message's paragraph or code, triple click the message, a fourth starts over", () => {
  const s = screen(document(user("the question"), assistant(REPLY)), { rows: 40 });
  install(s.tui);
  s.click(s.find("several"), 2);
  expect(s.copied).toEqual([`${PROSE}\nhard **break**`]);
  const first = s.find("A paragraph"), last = s.find("hard break", 9);
  expect((s.tui as any).getSelectionBounds()).toMatchObject({ start: { row: first[1], col: first[0] }, end: { row: last[1], col: last[0] + 1, boundary: true } });
  s.click(s.find("run()"), 2);
  expect(s.copied.at(-1)).toBe(CODE);
  s.click(s.find("several"), 3);
  expect(s.copied.slice(-2)).toEqual([`${PROSE}\nhard **break**`, REPLY]);
  const before = s.copied.length;
  s.click(s.find("several"), 4);
  expect(s.copied).toHaveLength(before + 2);
  s.click(s.find("question"), 3);
  expect(s.copied.at(-1)).toBe("the question");
});

test("a block that runs off a scrolled screen copies whole", () => {
  const s = screen(document(assistant("intro"), assistant(REPLY)), { rows: 4, columns: 20 });
  install(s.tui);
  s.view.scrollTo(5); s.tui.renderNow();
  s.click(s.find("wrap several"), 2);
  expect(s.copied).toEqual([`${PROSE}\nhard **break**`]);
});

test("dragging on from a repeated click in a message still selects what the drag covers", () => {
  const s = screen(document(assistant(REPLY)), { rows: 40 });
  install(s.tui);
  for (const [from, to, want] of [["enough", "several", "enough to wrap several"], ["several", "enough", "enough to wrap several"]] as const) {
    const at = s.find(from, 1), end = s.find(to, 1);
    s.click(at);
    s.send(0, ...at); s.send(32, ...end); s.send(0, ...end, "m");
    expect(s.copied.at(-1)).toBe(want);
    // Coming back to where it started is still a drag.
    s.click(at);
    s.send(0, ...at); s.send(32, ...end); s.send(32, ...at); s.send(0, ...at, "m");
    expect(s.copied.at(-1)).toBe(from);
  }
});

test("without copy on select the block waits for the explicit copy, and a new width or text drops it", async () => {
  const reply = assistant(REPLY);
  const s = screen(document(reply), { rows: 40, copyOnSelect: false });
  install(s.tui);
  s.click(s.find("several"), 2);
  expect(s.copied).toEqual([]);
  await expect(s.tui.copyActiveSelectionToClipboard()).resolves.toBe(true);
  expect(s.copied).toEqual([`${PROSE}\nhard **break**`]);
  reply.updateContent({ role: "assistant", content: [{ type: "text", text: "Other words that wrap onto rows of their own" }], stopReason: "stop" } as never);
  s.tui.renderNow();
  await expect(s.tui.copyActiveSelectionToClipboard()).resolves.toBe(false);
  s.click(s.find("Other"), 2);
  s.terminal.columns = 50; s.tui.renderNow();
  await expect(s.tui.copyActiveSelectionToClipboard()).resolves.toBe(false);
  expect(s.copied).toHaveLength(1);
  const failing = screen(document(assistant(REPLY)), { rows: 40, copyOnSelect: false, copy: async () => "no clipboard" });
  install(failing.tui);
  failing.click(failing.find("several"), 2);
  await expect(failing.tui.copyActiveSelectionToClipboard()).resolves.toBe(false);
});

test("a message that changes between press and release gets the ordinary selection", () => {
  const reply = assistant(REPLY);
  const s = screen(document(reply), { rows: 40 });
  install(s.tui);
  const at = s.find("several", 1);
  s.click(at);
  s.send(0, ...at);
  reply.updateContent({ role: "assistant", content: [{ type: "text", text: `${PROSE}\nchanged` }], stopReason: "stop" } as never);
  s.tui.renderNow();
  s.send(0, ...at, "m");
  expect(s.copied).toEqual(["several"]);
});

test("a single click in a message renders nothing extra", () => {
  const count = (installed: boolean) => {
    const doc = document(assistant(REPLY));
    const s = screen(doc, { rows: 40 });
    const release = installed ? install(s.tui) : () => undefined;
    const render = vi.spyOn(doc, "render");
    s.click(s.find("several"));
    release();
    return render.mock.calls.length;
  };
  expect(count(true)).toBe(count(false));
});

const LINKED = "see [the docs](https://x.io/docs) or [the code](https://x.io/code) now";
function linked() {
  const saved = getCapabilities();
  setCapabilities({ ...saved, hyperlinks: true });
  cleanups.push(() => setCapabilities(saved));
  const openUrl = vi.fn();
  const doc = document(assistant(LINKED));
  const s = screen(doc, { columns: 60, openUrl });
  return { s, openUrl, doc };
}

test("a message's link opens once, after the double-click window", () => {
  const { s, openUrl } = linked();
  install(s.tui);
  s.click(s.find("docs"));
  vi.advanceTimersByTime(500);
  expect(openUrl).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(openUrl.mock.calls).toEqual([["https://x.io/docs"]]);
  vi.advanceTimersByTime(5000);
  expect(openUrl).toHaveBeenCalledTimes(1);
});

test("a double or triple click on a link copies and never opens", () => {
  const { s, openUrl } = linked();
  install(s.tui);
  const at = s.find("docs");
  s.click(at, 2);
  expect(s.copied).toEqual(["https://x.io/docs"]);
  s.click(at, 3);
  expect(s.copied.at(-1)).toBe(LINKED);
  // The second press decides, however long it is held.
  vi.advanceTimersByTime(1000);
  s.send(0, ...at); s.send(0, ...at, "m");
  vi.advanceTimersByTime(400);
  s.send(0, ...at);
  vi.advanceTimersByTime(2000);
  s.send(0, ...at, "m");
  vi.advanceTimersByTime(2000);
  expect(openUrl).not.toHaveBeenCalled();
});

test("clicking a second link opens the first at once and both once", () => {
  const { s, openUrl } = linked();
  install(s.tui);
  const docs = s.find("docs"), code = s.find("code");
  s.send(0, ...docs); s.send(0, ...docs, "m");
  s.send(0, ...code);
  expect(openUrl.mock.calls).toEqual([["https://x.io/docs"]]);
  s.send(0, ...code, "m");
  vi.advanceTimersByTime(501);
  expect(openUrl.mock.calls).toEqual([["https://x.io/docs"], ["https://x.io/code"]]);
});

test("a waiting link is dropped by a reset, a new width, changed text or its installation's release", () => {
  const drops: ((x: ReturnType<typeof linked>, release: () => void) => void)[] = [
    ({ s }) => s.tui.resetTextSelection(),
    ({ s }) => { s.terminal.columns = 40; s.tui.renderNow(); },
    ({ s, doc }) => { doc.clear(); doc.addChild(assistant("gone")); s.tui.renderNow(); },
    (_x, release) => release(),
  ];
  const other = screen(document(md(PROSE)));
  install(other.tui); // Another installation keeps the patch alive.
  for (const drop of drops) {
    const x = linked();
    const release = install(x.s.tui);
    x.s.click(x.s.find("docs"));
    drop(x, release);
    vi.advanceTimersByTime(2000);
    expect(x.openUrl).not.toHaveBeenCalled();
    expect((x.s.tui as any).openUrl).toBe(x.openUrl);
  }
});

test("an error in Pi's release handler leaves its link opener in place", () => {
  const { s, openUrl } = linked();
  install(s.tui);
  const at = s.find("docs");
  vi.advanceTimersByTime(1000);
  s.send(0, ...at);
  const stop = vi.spyOn(s.tui as any, "stopSelectionAutoScroll").mockImplementation(() => { throw new Error("broken"); });
  expect(() => (s.tui as any).handleSelectionMouseEvent({ button: 0, release: true, x: at[0], y: at[1] })).toThrow("broken");
  stop.mockRestore();
  expect((s.tui as any).openUrl).toBe(openUrl);
});
