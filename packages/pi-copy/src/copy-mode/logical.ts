// Logical lines over a transcript drawn in rows: the rows a soft wrap split (wraps.ts) read as the
// one line the message wrote, with offsets that map both ways. Three coordinates meet here and are
// never interchangeable: a screen row and a UTF-16 index into its plain text, a logical line and a
// UTF-16 offset into it, and terminal cells (a wide character is one or two units and two cells).
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Match, Pos } from "./text.ts";
import { HARD, type Joins } from "./wraps.ts";

/** The part of a logical line one row shows: `text.slice(from, to)`, drawn from index `skip`. */
export interface Part { row: number; skip: number; from: number; to: number }
/** Rows `first` to `last` (inclusive), joined. */
export interface LogicalLine { first: number; last: number; text: string; parts: Part[] }

/** Rows as plain text; an array, or something that reads them on demand. */
export interface Rows { readonly length: number; at(row: number): string | undefined }

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** One unit, one cell, one character: the common case needs no segmentation. */
const SIMPLE = /^[\x20-\x7e]*$/;

/** Start of the character drawn at a cell; the text's length past its end. */
export function cellToOffset(text: string, cell: number): number {
  if (cell <= 0) return 0;
  if (SIMPLE.test(text)) return Math.min(text.length, Math.floor(cell));
  let at = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    at += visibleWidth(segment);
    if (cell < at) return index;
  }
  return text.length;
}

/** The cell where the character holding an offset starts; the text's width at its end. */
export function offsetToCell(text: string, offset: number): number {
  if (offset <= 0) return 0;
  if (SIMPLE.test(text)) return Math.min(text.length, offset);
  let cell = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    if (offset < index + segment.length) return cell;
    cell += visibleWidth(segment);
  }
  return cell;
}

/** The whole character holding an offset, half-open; empty at the text's end. */
export function graphemeRange(text: string, offset: number): [number, number] {
  if (offset >= text.length) return [text.length, text.length];
  const at = Math.max(0, offset);
  if (SIMPLE.test(text)) return [at, at + 1];
  const found = graphemes.segment(text).containing(at)!;
  return [found.index, found.index + found.segment.length];
}

/** An offset of `line` for a screen position; a wrap's indent maps to the row's first character. */
export function offsetInLine(line: LogicalLine, p: Pos): number {
  const part = line.parts[Math.max(0, Math.min(line.parts.length - 1, p.row - line.first))]!;
  return Math.max(part.from, Math.min(part.to, part.from + p.col - part.skip));
}

/** The screen position of an offset; whitespace a wrap dropped maps to the character after it. */
export function positionInLine(line: LogicalLine, offset: number): Pos {
  for (const part of line.parts) {
    if (offset < part.from) return { row: part.row, col: part.skip };
    if (offset < part.to) return { row: part.row, col: part.skip + offset - part.from };
  }
  const last = line.parts.at(-1)!;
  return { row: last.row, col: last.skip + last.to - last.from };
}

/** What a half-open range of `line` covers on screen: one piece per row, drawn characters only. */
export function lineSegments(line: LogicalLine, start: number, end: number): Match[] {
  const out: Match[] = [];
  for (const part of line.parts) {
    const from = Math.max(start, part.from), to = Math.min(end, part.to);
    if (from < to) out.push({ row: part.row, start: part.skip + from - part.from, end: part.skip + to - part.from });
  }
  return out;
}

export class LogicalDocument {
  private readonly runs = new Map<number, LogicalLine>();
  private index: { lines: LogicalLine[]; text: string[]; ordinal: Map<LogicalLine, number> } | undefined;

  constructor(readonly plain: Rows, readonly joins: Joins = HARD) {}

  /** The logical line a row belongs to. Reads only the wraps next to it. */
  line(row: number): LogicalLine {
    const known = this.runs.get(row);
    if (known) return known;
    let first = row;
    while (first > 0 && this.joins(first - 1)) first--;
    let text = this.plain.at(first) ?? "";
    const parts: Part[] = [{ row: first, skip: 0, from: 0, to: text.length }];
    let last = first;
    for (let join = this.joins(last); join && last + 1 < this.plain.length; join = this.joins(last)) {
      last++;
      text += join.gap;
      const from = text.length;
      text += (this.plain.at(last) ?? "").slice(join.skip);
      parts.push({ row: last, skip: join.skip, from, to: text.length });
    }
    const line = { first, last, text, parts };
    for (let r = first; r <= last; r++) this.runs.set(r, line);
    return line;
  }

  /** Every logical line, built on the first whole-document search or word motion. */
  private all() {
    if (this.index) return this.index;
    const lines: LogicalLine[] = [];
    const ordinal = new Map<LogicalLine, number>();
    for (let row = 0; row < this.plain.length;) {
      const line = this.line(row);
      ordinal.set(line, lines.length);
      lines.push(line);
      row = line.last + 1;
    }
    return this.index = { lines, text: lines.map((l) => l.text), ordinal };
  }

  get lines(): readonly string[] { return this.all().text; }

  /** Screen position to logical line and offset. */
  at(p: Pos): Pos {
    const line = this.line(p.row);
    return { row: this.all().ordinal.get(line)!, col: offsetInLine(line, p) };
  }

  /** Logical line and offset to screen position. */
  screen(p: Pos): Pos {
    return positionInLine(this.all().lines[p.row]!, p.col);
  }

  /** What a match in `lines` covers on screen; empty when it is only whitespace a wrap dropped. */
  segments(m: Match): Match[] {
    return lineSegments(this.all().lines[m.row]!, m.start, m.end);
  }

  /** First and last position of the whole logical lines two positions span, in reading order. */
  bounds(a: Pos, b: Pos): [Pos, Pos] {
    const [s, e] = a.row <= b.row ? [a, b] : [b, a];
    const last = this.line(e.row).last;
    return [{ row: this.line(s.row).first, col: 0 }, { row: last, col: Math.max(0, (this.plain.at(last)?.length ?? 0) - 1) }];
  }
}
