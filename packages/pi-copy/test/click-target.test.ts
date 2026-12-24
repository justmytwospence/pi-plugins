// What a click in a real message resolves to: the source copied and the cells highlighted.
import { afterEach, expect, test } from "vitest";
import { AssistantMessageComponent, UserMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, type MarkdownTheme, Spacer, Text, getCapabilities, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import { resolveClick } from "../src/click-target.ts";
import { plainRow } from "../src/copy-mode/wraps.ts";

initTheme("dark", false);
const id = (s: string) => s;
const theme: MarkdownTheme = {
  heading: id, link: id, linkUrl: id, code: id, codeBlock: id, codeBlockBorder: id, quote: id, quoteBorder: id,
  hr: id, listBullet: id, bold: id, italic: id, strikethrough: id, underline: id,
};
const capabilities = getCapabilities();
afterEach(() => setCapabilities(capabilities));

const user = (text: string, transformers: any[] = []) => new UserMessageComponent(text, theme, 1, transformers);
const message = (content: unknown[], transformers: any[] = []) =>
  new AssistantMessageComponent({ role: "assistant", content, stopReason: "stop", timestamp: 0 } as never, false, theme, "Thinking...", 1, transformers);
const assistant = (text: string, transformers: any[] = []) => message([{ type: "text", text }], transformers);

function show(width: number, ...children: Component[]) {
  const doc = new Container();
  for (const child of children) doc.addChild(child);
  const lines = [...doc.render(width)], plain = lines.map(plainRow);
  const at = (text: string, nth = 0) => {
    const row = plain.map((line, i) => line.includes(text) ? i : -1).filter((i) => i >= 0)[nth]!;
    expect(row, `drawn: ${text}`).toBeGreaterThanOrEqual(0);
    return { row, col: visibleWidth(plain[row]!.slice(0, plain[row]!.indexOf(text))) };
  };
  return { doc, lines, plain, at, click: (text: string, count: 1 | 2 | 3 = 2, nth = 0) => resolveClick(doc, width, lines, at(text, nth), count) };
}
const PROSE = "Some *plain* prose that is long enough to wrap over several rows here.\nA hard break stays.";

test("a paragraph copies its source at every width, soft wraps never and hard breaks always", () => {
  for (const width of [16, 32, 80, 120]) for (const make of [user, assistant]) {
    const s = show(width, make(`# Title\n\n${PROSE}\n\n- item\n\nend`));
    for (const word of ["prose", "break"]) expect(s.click(word), String(width)).toMatchObject({ kind: "paragraph", text: PROSE });
    const target = s.click("prose")!;
    expect(target.start).toEqual(s.at("Some"));
    expect(target.end).toEqual({ row: s.at("stays.").row, col: s.at("stays.").col + 6 });
    // Headings and lists keep the ordinary selection.
    expect(s.click("Title")).toBeUndefined();
    expect(s.click("item")).toBeUndefined();
  }
});

test("repeated text resolves by position", () => {
  const s = show(40, assistant("same\n\nmiddle\n\nsame"), new Spacer(1), assistant("same"));
  expect([0, 1, 2].map((nth) => s.click("same", 2, nth)!.start)).toEqual([0, 1, 2].map((nth) => s.at("same", nth)));
  expect(s.click("same", 3, 1)!.text).toBe("same\n\nmiddle\n\nsame");
  expect(s.click("same", 3, 2)!.text).toBe("same");
});

test("a fenced block copies its code without the fences", () => {
  const code = "const path = 'src/a/file.ts:42';  \n\n\tif (x) {\n    a_call_that_is_long_enough_to_wrap(with, many, arguments);\n```\n\t}";
  for (const width of [24, 80]) for (const [open, close] of [["````ts title", "````"], ["~~~", "~~~~  "]]) {
    const s = show(width, assistant(`before\n\n${open}\n${code}\n${close}\n\nafter`));
    // A path in code is part of the code.
    for (const word of ["const", "42", "many"]) expect(s.click(word), `${width} ${open}`).toMatchObject({ kind: "code", text: code });
    const target = s.click("const")!;
    expect(target.start).toEqual(s.at("const"));
    expect(target.end.row).toBe(s.plain.findLastIndex((row) => row.trim() === "}"));
    // The delimiters belong to the block.
    expect(resolveClick(s.doc, width, s.lines, { row: target.start.row - 1, col: 1 }, 2)?.text).toBe(code);
    expect(resolveClick(s.doc, width, s.lines, { row: target.end.row + 1, col: 1 }, 2)?.text).toBe(code);
  }
});

test("empty and unclosed fences are left alone", () => {
  expect(show(40, assistant("```ts\n```\n\nx")).click("```ts")).toBeUndefined();
  expect(show(40, assistant("text\n\n```ts\nhalf")).click("half")).toBeUndefined();
});

test("addresses copy whole, wrapped or not, without the punctuation around them", () => {
  const url = "https://example.com/a/very/long/path?at=all", file = "packages/some-package/src/deeply/nested/file.ts:42:7";
  setCapabilities({ ...capabilities, hyperlinks: false });
  for (const width of [20, 120]) {
    const s = show(width, assistant(`See ${url}, then (${file}).\n\n- ${file}`));
    expect(s.click("https"), String(width)).toMatchObject({ kind: "url", text: url, start: s.at("https") });
    expect(s.click("at=")!.text).toBe(url);
    expect(s.click("file.ts", 2, 0)).toMatchObject({ kind: "path", text: file });
    expect(s.click("file.ts", 2, 1)!.text).toBe(file);
    expect(s.click("See")!.kind).toBe("paragraph");
  }
});

test("a live link copies where it goes; one click resolves nothing else", () => {
  setCapabilities({ ...capabilities, hyperlinks: true });
  const url = "https://x.io/a/longer/target/that/wraps";
  const s = show(24, assistant(`go [to docs](https://x.io/docs) or ${url} now`));
  const at = s.at("to docs");
  for (const count of [1, 2] as const) expect(s.click("docs", count)).toEqual({ kind: "link", text: "https://x.io/docs", start: at, end: { row: at.row, col: at.col + 7 } });
  const whole = s.click("https", 2)!;
  expect(whole).toMatchObject({ kind: "link", text: url, start: s.at("https") });
  expect(whole.end.row).toBeGreaterThan(whole.start.row);
  expect(s.click("go", 1)).toBeUndefined();
});

test("wide and combined characters keep their cells", () => {
  const text = "\u65e5\u672c\u8a9e cafe\u0301 \u{1F468}\u200d\u{1F469}\u200d\u{1F467} src/\u0061/b.ts:3 ok";
  const s = show(60, assistant(text));
  const path = s.at("src/");
  expect(s.click("src/")).toEqual({ kind: "path", text: "src/a/b.ts:3", start: path, end: { row: path.row, col: path.col + 12 } });
  expect(s.click("cafe")).toMatchObject({ text, end: { col: visibleWidth(s.plain[path.row]!) } });
});

test("a triple click takes the message's text parts, not its thinking or tool calls", () => {
  const s = show(40, message([
    { type: "text", text: "\nfirst part\n" }, { type: "thinking", thinking: "secret musing" },
    { type: "toolCall", id: "1", name: "bash", arguments: {} }, { type: "text", text: "```\ncode\n```" },
  ]));
  const target = s.click("first", 3)!;
  expect(target).toMatchObject({ kind: "message", text: "first part\n\n```\ncode\n```", start: s.at("first") });
  expect(target.end.row).toBe(s.plain.findLastIndex((row) => row.includes("```")));
  expect(s.click("musing", 2)).toBeUndefined();
  expect(s.click("musing", 3)).toBeUndefined();
});

test("a clock beside a prompt is neither copied nor clickable", () => {
  const prompt = user("hello there");
  const render = prompt.render.bind(prompt);
  const label = (text: string) => { prompt.render = (width) => render(width).map((row, i) => i === 1 ? plainRow(row).padEnd(width - text.length - 1) + `${text} ` : row); };
  label("10:42 AM");
  const s = show(40, prompt);
  for (const count of [2, 3] as const) expect(s.click("hello", count)).toMatchObject({ text: "hello there", end: { row: 1, col: 12 } });
  expect(s.click("10:42", 3)).toBeUndefined();
  // Any other change to the rows is a layout this does not know.
  prompt.render = (width) => render(width).map((row, i) => i === 1 ? `${plainRow(row)} x` : row);
  expect(show(40, prompt).click("hello", 3)).toBeUndefined();
});

test("anything that cannot be verified resolves to nothing", () => {
  const good = show(40, assistant("a paragraph"));
  const at = good.at("paragraph");
  // Stale rows, padding, blank space, another layout, and components that are not messages.
  expect(resolveClick(good.doc, 40, good.lines.map((row) => row.replace("a p", "b p")), at, 2)).toBeUndefined();
  expect(resolveClick(good.doc, 40, good.lines, { row: at.row, col: 0 }, 2)).toBeUndefined();
  expect(resolveClick(good.doc, 40, good.lines, { row: at.row, col: 30 }, 3)).toBeUndefined();
  expect(resolveClick(undefined, 40, good.lines, at, 2)).toBeUndefined();
  expect(show(40, new Text("a paragraph", 0, 0)).click("paragraph")).toBeUndefined();
  class ToolCard extends Container {}
  const card = new ToolCard();
  card.addChild(assistant("a paragraph"));
  expect(show(40, card).click("paragraph")).toBeUndefined();
  // Hidden, unsafe and oversized sources.
  expect(show(40, assistant("a paragraph <!-- hidden -->")).click("paragraph")).toBeUndefined();
  expect(show(40, assistant("a paragraph\x07")).click("paragraph")).toBeUndefined();
  expect(show(40, assistant(Array(300).fill("a paragraph").join("\n\n"))).click("paragraph")).toBeUndefined();
});

test("a transformed message copies its source when its blocks still match, and nothing when they do not", () => {
  const upper = (text: string) => text.replace("word", "WORD");
  expect(show(40, assistant("one word", [upper])).click("WORD")!.text).toBe("one word");
  const whole = (text: string) => text.includes("two") ? text.replace("one", "ONE") : text;
  expect(show(40, assistant("one\n\ntwo", [whole])).click("ONE")).toBeUndefined();
});

test("CRLF sources copy with LF, and the message's own caches stay as they were", () => {
  const s = show(40, user("one\r\ntwo\r\n\r\nthree"));
  const leaf = (s.doc.children[0] as Container).children[0] as any;
  const cached = leaf.cachedLines;
  expect(s.click("one")!.text).toBe("one\ntwo");
  expect(s.click("one", 3)!.text).toBe("one\ntwo\n\nthree");
  expect(leaf.cachedLines).toBe(cached);
  expect(leaf.text).toBe("one\r\ntwo\r\n\r\nthree");
});
