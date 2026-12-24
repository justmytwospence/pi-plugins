// What a repeated click in the transcript means: the paragraph, code block, address or message under
// the pointer, as its Markdown source rather than the rows on screen.
//
// Everything is found by position. The message under the pointer is rendered again, block by block,
// and a block counts only when the whole message comes back as the rows on screen. Anything that does
// not match resolves to nothing, and the caller keeps its ordinary selection.
import { getOsc8LinkAtColumn, visibleWidth } from "@earendil-works/pi-tui";
import { LogicalDocument, cellToOffset, lineSegments, offsetInLine, offsetToCell } from "./copy-mode/logical.ts";
import { PRESETS, findAll } from "./copy-mode/text.ts";
import { type MessageRows, type Renderable, type TextLeaf, isTextLeaf, messageAtRow, plainRow, renderable, sameRows, throwaway, transcriptJoins } from "./copy-mode/wraps.ts";
import { type Block, parseBlocks } from "./segments.ts";

/** A transcript row and a terminal cell in it. */
export interface Cell { row: number; col: number }
/** `text` is what to copy; `start` to `end` (exclusive) is what to highlight. */
export interface ClickTarget { kind: "link" | "url" | "path" | "code" | "paragraph" | "message"; text: string; start: Cell; end: Cell }

/** A message's Markdown component, its rows as it drew them, and the transcript row they start on. */
interface Leaf { node: TextLeaf; start: number; plain: string[] }
/** A block and the rows it covers in its leaf (`to` exclusive). */
interface PlacedBlock { block: Block; from: number; to: number }

const MAX_BLOCKS = 256;
const MAX_CELLS = 2_000_000;
/** Stands in for a fence's code to find the rows its delimiters take. */
const SENTINEL = "\u00a4";
/** Control characters other than tab and line feed. */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

const newlines = (text: string) => text.replace(/\r\n?/gu, "\n");
const isMarkdown = (value: unknown): value is TextLeaf => renderable(value) && value.constructor?.name === "Markdown" && isTextLeaf(value);
const firstCell = (row: string) => visibleWidth(/^\s*/u.exec(row)![0]);

/** The Markdown components that hold a message's own text, or undefined when its layout is unknown. */
function messageLeaves({ node, start, rows }: MessageRows, width: number): Leaf[] | undefined {
  const raw = node as { text?: unknown; children?: unknown; contentContainer?: { children?: unknown }; lastMessage?: { content?: unknown } };
  if (node.constructor.name === "UserMessageComponent") {
    const child = Array.isArray(raw.children) && raw.children.length === 1 ? raw.children[0] as unknown : undefined;
    if (!isMarkdown(child) || child.text !== raw.text) return undefined;
    const plain = child.render(width).map(plainRow);
    return sameButClock(plain, rows.map(plainRow), width) ? [{ node: child, start, plain }] : undefined;
  }
  const children = raw.contentContainer?.children;
  const content = raw.lastMessage?.content;
  if (!Array.isArray(children) || !children.every(renderable) || !Array.isArray(content)) return undefined;
  const leaves: Leaf[] = [];
  const composed: string[] = [];
  for (const child of children as Renderable[]) {
    const drawn = child.render(width);
    if (isMarkdown(child)) leaves.push({ node: child, start: start + composed.length, plain: drawn.map(plainRow) });
    for (const row of drawn) composed.push(row);
  }
  const texts = (content as { type?: string; text?: unknown }[])
    .filter((part) => part?.type === "text" && typeof part.text === "string" && part.text.trim()).map((part) => (part.text as string).trim());
  if (!sameRows(composed, rows) || leaves.length !== texts.length || leaves.some((leaf, i) => leaf.node.text !== texts[i])) return undefined;
  return leaves;
}

/** Whether `drawn` is `plain`, give or take one label set against the right edge of a row (pi-cc-render's clock). */
function sameButClock(plain: readonly string[], drawn: readonly string[], width: number): boolean {
  if (plain.length !== drawn.length) return false;
  let labels = 0;
  return plain.every((row, i) => {
    const shown = drawn[i]!;
    if (shown === row) return true;
    return ++labels === 1 && shown.startsWith(row) && /^\s{2,}\S/u.test(shown.slice(row.length)) && visibleWidth(shown) === width - 1;
  });
}

/** The same component with another text: same theme, width rules and options, no shared caches. */
function renderSource(leaf: Leaf, source: string, width: number): string[] {
  const copy = throwaway(leaf.node, false) as TextLeaf & Record<string, unknown>;
  for (const key of ["cachedTokens", "lexedBlocks"]) if (key in copy) copy[key] = undefined;
  copy.text = source;
  copy.paddingY = 0;
  const rows = copy.render(width).map(plainRow);
  while (rows.length && !rows.at(-1)) rows.pop();
  while (rows.length && !rows[0]) rows.shift();
  return rows;
}

/** Every block of the leaf with its rows; undefined unless together they draw the leaf exactly. */
function placeBlocks(leaf: Leaf, lines: readonly string[], width: number): PlacedBlock[] | undefined {
  const blocks = parseBlocks(lines);
  if (blocks.length > MAX_BLOCKS || leaf.plain.length * width > MAX_CELLS) return undefined;
  const placed: PlacedBlock[] = [];
  let at = 0, cells = 0;
  for (const block of blocks) {
    const source = lines.slice(block.start, block.end).join("\n");
    // Pi hides HTML comments, so what is on screen would not be all that is copied.
    if (block.type !== "fence" && source.includes("<!--")) return undefined;
    const rows = renderSource(leaf, source, width);
    if ((cells += rows.length * width) > MAX_CELLS) return undefined;
    if (rows.length) while (at < leaf.plain.length && !leaf.plain[at]) at++;
    if (rows.some((row, i) => leaf.plain[at + i] !== row)) return undefined;
    placed.push({ block, from: at, to: at += rows.length });
  }
  return leaf.plain.slice(at).some(Boolean) ? undefined : placed;
}

function codeTarget(leaf: Leaf, lines: readonly string[], { block, from, to }: PlacedBlock, width: number): ClickTarget | undefined {
  if (block.type !== "fence" || !block.body.trim() || block.end - block.start < 3) return undefined;
  const opener = lines[block.start]!, closer = lines[block.end - 1]!;
  const run = /^ {0,3}(`+|~+)[ \t]*$/u.exec(closer)?.[1];
  if (!run || run[0] !== block.fence[0] || run.length < block.fence.length || opener.includes(SENTINEL)) return undefined;
  // The same fence around one known character shows which rows are the delimiters'.
  const frame = renderSource(leaf, [opener, SENTINEL, closer].join("\n"), width);
  const head = frame.findIndex((row) => row.trim() === SENTINEL);
  if (head < 0) return undefined;
  const tail = frame.length - head - 1;
  const rows = leaf.plain.slice(from, to);
  if (rows.length <= head + tail || !sameRows(rows.slice(0, head), frame.slice(0, head)) || !sameRows(rows.slice(rows.length - tail), frame.slice(head + 1))) return undefined;
  return rowsTarget("code", block.body, leaf, from + head, to - tail);
}

/** A target covering the leaf's rows `from` to `to` (exclusive), without blank rows at either end. */
function rowsTarget(kind: ClickTarget["kind"], text: string, leaf: Leaf, from: number, to: number, lastLeaf = leaf): ClickTarget | undefined {
  while (from < leaf.plain.length && !leaf.plain[from]) from++;
  while (to > 0 && !lastLeaf.plain[to - 1]) to--;
  const first = leaf.plain[from], last = lastLeaf.plain[to - 1];
  if (!first || !last) return undefined;
  return { kind, text, start: { row: leaf.start + from, col: firstCell(first) }, end: { row: lastLeaf.start + to - 1, col: visibleWidth(last) } };
}

/** The URL or path at a cell of the leaf, whole when a wrap split it. */
function addressAt(leaf: Leaf, width: number, point: Cell): ClickTarget | undefined {
  const row = point.row - leaf.start;
  const doc = new LogicalDocument(leaf.plain, transcriptJoins(leaf.node, width, leaf.plain.length, leaf.plain, [0, leaf.plain.length]));
  const line = doc.line(row);
  const col = cellToOffset(leaf.plain[row]!, point.col);
  if (col < line.parts[row - line.first]!.skip) return undefined;
  const at = offsetInLine(line, { row, col });
  for (const kind of ["url", "path"] as const) {
    const match = findAll([line.text], PRESETS[kind].pattern, PRESETS[kind].filter).find((m) => m.start <= at && at < m.end);
    if (!match) continue;
    const segments = lineSegments(line, match.start, match.end), first = segments[0]!, last = segments.at(-1)!;
    return {
      kind, text: line.text.slice(match.start, match.end),
      start: { row: leaf.start + first.row, col: offsetToCell(leaf.plain[first.row]!, first.start) },
      end: { row: leaf.start + last.row, col: offsetToCell(leaf.plain[last.row]!, last.end) },
    };
  }
  return undefined;
}

function linkTarget(leaf: Leaf, width: number, line: string, point: Cell, whole: boolean): ClickTarget | undefined {
  const url = getOsc8LinkAtColumn(line, point.col);
  if (!url) return undefined;
  const address = whole ? addressAt(leaf, width, point) : undefined;
  if (address?.text === url) return { ...address, kind: "link" };
  const edge = visibleWidth(plainRow(line));
  let start = point.col, end = point.col + 1;
  while (start > 0 && getOsc8LinkAtColumn(line, start - 1) === url) start--;
  while (end < edge && getOsc8LinkAtColumn(line, end) === url) end++;
  return { kind: "link", text: url, start: { row: point.row, col: start }, end: { row: point.row, col: end } };
}

function resolve(document: unknown, width: number, lines: readonly string[], point: Cell, count: 1 | 2 | 3): ClickTarget | undefined {
  const message = messageAtRow(document, width, lines, point.row);
  const leaves = message && messageLeaves(message, width);
  const leaf = leaves?.find(({ start, plain }) => start <= point.row && point.row < start + plain.length);
  if (!leaves || !leaf) return undefined;
  const row = point.row - leaf.start;
  if (point.col < leaf.node.paddingX || point.col >= visibleWidth(leaf.plain[row]!)) return undefined;
  if (count === 3) {
    const last = leaves.at(-1)!;
    return rowsTarget("message", leaves.map(({ node }) => newlines(node.text)).join("\n\n"), leaves[0]!, 0, last.plain.length, last);
  }
  const link = linkTarget(leaf, width, lines[point.row]!, point, count === 2);
  if (link || count === 1) return link;
  const source = newlines(leaf.node.text).split("\n");
  const hit = placeBlocks(leaf, source, width)?.find(({ from, to }) => from <= row && row < to);
  if (!hit) return undefined;
  if (hit.block.type === "fence") return codeTarget(leaf, source, hit, width);
  const address = addressAt(leaf, width, point);
  if (address || hit.block.type !== "paragraph") return address;
  return rowsTarget("paragraph", source.slice(hit.block.start, hit.block.end).join("\n"), leaf, hit.from, hit.to);
}

/**
 * What the `count`th click at `point` copies, from the rows on screen (`lines`) and the document that
 * drew them at `width`. A single click resolves only a link, a double click also a code block, an
 * address or a paragraph, a triple click the message. Undefined when any of it cannot be verified.
 */
export function resolveClick(document: unknown, width: number, lines: readonly string[], point: Cell, count: 1 | 2 | 3): ClickTarget | undefined {
  try {
    const target = resolve(document, width, lines, point, count);
    return target && target.text.trim() && !UNSAFE.test(target.text) ? target : undefined;
  } catch { return undefined; }
}
