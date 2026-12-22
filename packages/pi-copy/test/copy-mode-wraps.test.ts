import { expect, test } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { Box, Container, Markdown, type MarkdownTheme, MouseRegion, Spacer, Text, visibleWidth } from "@earendil-works/pi-tui";
import { snapshotSession } from "../src/copy-mode/snapshot.ts";
import { extract } from "../src/copy-mode/text.ts";
import { CopyModeView } from "../src/copy-mode/view.ts";
import { alignJoins, transcriptJoins } from "../src/copy-mode/wraps.ts";

const sgr = (code: number) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
const markdownTheme: MarkdownTheme = {
  heading: sgr(1), link: sgr(4), linkUrl: sgr(2), code: sgr(33), codeBlock: sgr(32), codeBlockBorder: sgr(2),
  quote: sgr(3), quoteBorder: sgr(2), hr: sgr(2), listBullet: sgr(36), bold: sgr(1), italic: sgr(3),
  strikethrough: sgr(9), underline: sgr(4),
};
const plain = (line: string) => stripVTControlCharacters(line).replace(/\s+$/u, "");

const PARAGRAPH = "A paragraph that is long enough to wrap several times across the narrow width used here.";
const ITEM = "a list item that also runs long enough to wrap onto a second row";
const QUOTE = "quoted text that is long enough to wrap onto the next row too";
const URL = "https://example.com/a/very/long/path/that/cannot/fit/on/one/row/at/all";
const REPLY = [
  PARAGRAPH, "", `- ${ITEM}`, "- short", "", "| col a | col b |", "|---|---|", "| one long table cell value | two |", "",
  `> ${QUOTE}`, "", URL,
].join("\n");

/** Pi's user message: a container that marks its first and last rows with OSC 133 zones. */
class UserMessage extends Container {
  constructor(text: string) { super(); this.addChild(new Markdown(text, 1, 1, markdownTheme)); }
  override render(width: number): string[] {
    const lines = super.render(width);
    lines[0] = `\x1b]133;A\x07${lines[0]}`;
    lines[lines.length - 1] = `\x1b]133;B\x07\x1b]133;C\x07${lines.at(-1)}`;
    return lines;
  }
}

function transcript(width: number) {
  const doc = new Container();
  doc.addChild(new UserMessage("please write a long enough prompt that it wraps in the narrow transcript"));
  doc.addChild(new Spacer(1));
  doc.addChild(new MouseRegion(new Markdown(REPLY, 1, 0, markdownTheme), () => undefined));
  doc.addChild(new Spacer(1));
  doc.addChild(new Text("a plain text component that wraps at the narrow width as well", 1, 0));
  const box = new Box(1, 0);
  box.addChild(new Text("boxed output keeps the rows it was drawn with, wraps included", 0, 0));
  doc.addChild(box);
  const lines = doc.render(width).map(plain);
  return { doc, lines, joins: transcriptJoins(doc, width, lines.length) };
}

const yankAll = ({ lines, joins }: ReturnType<typeof transcript>) =>
  extract(lines, { row: 0, col: 0 }, { row: lines.length - 1, col: 0 }, true, joins);

test("a yank joins rows Pi soft-wrapped back into the lines the message wrote", () => {
  const t = transcript(40);
  expect(t.lines.length).toBeGreaterThan(25);
  const text = yankAll(t);
  for (const line of [
    "please write a long enough prompt that it wraps in the narrow transcript",
    PARAGRAPH, `- ${ITEM}`, "- short", `│ ${QUOTE}`, URL,
    "a plain text component that wraps at the narrow width as well",
  ]) expect(text.split("\n")).toContain(line);
  // A table laid out by width and a component that is not a plain text leaf keep their rows.
  expect(text).toContain("│ one long table cell value │ two   │");
  expect(text).toMatch(/boxed output keeps the rows it was\n\s*drawn with/);
});

test("character-wise selections join across a wrap; one row of a wrapped line stays one row", () => {
  const t = transcript(40);
  const start = t.lines.findIndex((l) => l.includes("A paragraph"));
  const end = t.lines.findIndex((l) => l.includes("width used here."));
  expect(end).toBeGreaterThan(start + 1);
  const col = t.lines[start]!.indexOf("long");
  const endCol = t.lines[end]!.indexOf("used") + 3;
  expect(extract(t.lines, { row: start, col }, { row: end, col: endCol }, false, t.joins))
    .toBe("long enough to wrap several times across the narrow width used");
  expect(extract(t.lines, { row: start, col: 0 }, { row: start, col: 0 }, true, t.joins)).toBe(t.lines[start]!.trim());
  // Wide enough that nothing wraps: every row is its own line.
  const wide = transcript(200);
  for (let row = 0; row < wide.lines.length; row++) expect(wide.joins(row)).toBeUndefined();
});

test("reading the wraps leaves the live components' render caches in place", () => {
  const leaf = new Markdown(REPLY, 1, 0, markdownTheme);
  const doc = new Container();
  doc.addChild(leaf);
  const rows = leaf.render(40);
  const joins = transcriptJoins(doc, 40, rows.length);
  expect(rows.some((_, i) => joins(i))).toBe(true);
  expect(leaf.render(40)).toBe(rows);
});

test("a document that does not match the snapshot, or that throws, keeps every break", () => {
  const doc = new Container();
  doc.addChild(new Text(PARAGRAPH, 0, 0));
  expect(transcriptJoins(doc, 20, 1)(0)).toBeUndefined();
  const broken = { render: () => { throw new Error("boom"); } };
  expect(transcriptJoins(broken, 20, 3)(0)).toBeUndefined();
});

test("alignment only joins rows that spell a wide row, and resynchronizes at blank rows", () => {
  expect(alignJoins(["foo", "bar"], ["foo", "bar"])).toEqual([undefined, undefined]);
  expect(alignJoins(["foo", "bar"], ["foo bar"])).toEqual([{ gap: " ", skip: 0 }, undefined]);
  expect(alignJoins(["abcdef", "ghi"], ["abcdefghi"])).toEqual([{ gap: "", skip: 0 }, undefined]);
  expect(alignJoins(["x", "y", "", "one", "two"], ["drawn differently", "", "one two"]))
    .toEqual([undefined, undefined, undefined, { gap: " ", skip: 0 }, undefined]);
  expect(alignJoins(["", "foo"], ["foo"])).toEqual([undefined, undefined]);
  // An indented word longer than the row leaves its indent alone on the row before.
  expect(alignJoins(["", "  abc", "  def"], ["    abcdef"])).toEqual([{ gap: "    ", skip: 2 }, { gap: "", skip: 2 }, undefined]);
  expect(alignJoins(["", "  foo"], ["", "  foo"])).toEqual([undefined, undefined]);
});

test("the session-text fallback joins the rows it cut at a column", () => {
  const s = snapshotSession([{ type: "message", message: { role: "assistant", content: "hello world, this is a long line" } }], 12);
  expect(s.lines.slice(0, 3)).toEqual(["hello world,", " this is a l", "ong line"]);
  expect(extract(s.plain, { row: 0, col: 0 }, { row: 2, col: 0 }, true, s.joins)).toBe("hello world, this is a long line");
});

test("copy mode's yanks use the snapshot's joins", async () => {
  const t = transcript(40);
  const copied: string[] = [];
  const view = new CopyModeView({ lines: t.lines, plain: t.lines, joins: t.joins, blocks: [], scrollTop: 0, viewportHeight: 0, fallback: false },
    { fg: (_c, s) => s, bold: (s) => s }, () => 80,
    { copy: async (s) => { copied.push(s); }, insert: () => undefined, done: () => undefined, requestRender: () => undefined });
  const start = t.lines.findIndex((l) => l.includes("A paragraph"));
  for (const k of ["g", "g", ...`${start}j`, "V", "j", "j", "y"]) view.handleInput(k);
  await Promise.resolve();
  expect(copied).toEqual([PARAGRAPH]);
});

const SKIP = Symbol.for("pi-prose-width.skip");
/** pi-prose-width in miniature: prose wraps at a measure narrower than the pane, unless opted out. */
class Measured extends Markdown {
  widths: number[] = [];
  override render(width: number): string[] {
    this.widths?.push(width);
    return super.render((this as { [SKIP]?: boolean })[SKIP] ? width : Math.min(width, 30));
  }
}
const joined = (doc: Container, width: number, expected?: string[]) => {
  const lines = doc.render(width).map(plain);
  return extract(lines, { row: 0, col: 0 }, { row: lines.length - 1, col: 0 }, true, transcriptJoins(doc, width, lines.length, expected));
};

test("prose held to a measure still joins, and only the copy opts out of it", () => {
  const leaf = new Measured(PARAGRAPH, 0, 0, markdownTheme);
  const doc = new Container();
  doc.addChild(leaf);
  for (const width of [24, 46, 180]) expect(joined(doc, width)).toBe(PARAGRAPH);
  expect(SKIP in leaf).toBe(false);
});

test("spacing, links and code survive the wraps", () => {
  const code = 'run --flag   "two  spaces" && echo one more argument here';
  const doc = new Container();
  doc.addChild(new Text(`wide   gaps ${"between  words ".repeat(4).trim()}`, 1, 0));
  doc.addChild(new Markdown(`\`\`\`\n    ${code}\n\n  ${code}\n\`\`\`\n\n[a link label that wraps on a narrow row](https://example.com/x)`, 0, 0, markdownTheme));
  for (const width of [24, 31, 46]) {
    const text = joined(doc, width);
    expect(text).toContain(`wide   gaps ${"between  words ".repeat(4).trim()}`);
    expect(text).toContain(`${code}\n\n`);
    expect(text).toContain("a link label that wraps on a narrow row");
  }
});

test("rows other than those on screen, and leaves too costly to measure, stay hard", () => {
  const doc = new Container();
  doc.addChild(new Text(PARAGRAPH, 0, 0));
  const rows = doc.render(20);
  expect(transcriptJoins(doc, 20, rows.length, rows)(0)).toBeDefined();
  expect(transcriptJoins(doc, 20, rows.length, rows.map(() => "another frame"))(0)).toBeUndefined();
  const long = new Container();
  long.addChild(new Text(`${"x".repeat(3900)}\n${"short line\n".repeat(600)}`, 0, 0));
  expect(transcriptJoins(long, 20, long.render(20).length)(0)).toBeUndefined();
});

test("wraps are those of the moment they were read, and one leaf at a time", () => {
  const first = new Measured(PARAGRAPH, 0, 0, markdownTheme), second = new Measured(PARAGRAPH, 0, 0, markdownTheme);
  const doc = new Container();
  doc.addChild(first); doc.addChild(second);
  const lines = doc.render(24).map(plain);
  const joins = transcriptJoins(doc, 24, lines.length);
  // The copies share the arrays the live leaves had, so a wide render of either would show here.
  first.widths.length = second.widths.length = 0;
  first.setText("something else entirely");
  expect(extract(lines, { row: 0, col: 0 }, { row: lines.length / 2 - 1, col: 0 }, true, joins)).toBe(PARAGRAPH);
  expect(first.widths).toHaveLength(1);
  expect(second.widths).toHaveLength(0);
});

test("the session-text fallback cuts between characters and keeps every space", () => {
  const read = (text: string, width: number) => {
    const s = snapshotSession([{ type: "message", message: { role: "assistant", content: text } }], width);
    const last = s.lines.length - 2;
    for (const line of s.lines) expect([...new Intl.Segmenter().segment(line)].length <= 1 || visibleWidth(line) <= width).toBe(true);
    return extract(s.plain, { row: 0, col: 0 }, { row: last, col: 0 }, true, s.joins);
  };
  const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
  for (const text of ["\u65e5\u672c\u8a9e\u306e\u6587\u7ae0", "cafe\u0301 cafe\u0301 cafe\u0301", `${family}${family} ${family}`, "one          two     three", "a\nb"]) {
    for (const width of [1, 2, 3, 5]) expect(read(text, width), `${text} at ${width}`).toBe(text);
  }
});
