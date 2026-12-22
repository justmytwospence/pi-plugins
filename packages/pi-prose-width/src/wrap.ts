// Where a row ends when Pi's own word wrap has no good answer: a URL or path longer than the row
// breaks after a separator instead of wherever the columns ran out, and wrapped code hangs under
// its line so a continuation does not read as a new one. Only breaks and leading spaces change:
// no character is added inside a word and none is lost, so a copy can put the line back together.
import { sliceByColumn, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Longer lines (minified output and the like) keep Pi's wrapping. */
const MAX_CELLS = 4000;
const MIN_WIDTH = 8;
/** Narrower than this a hanging indent costs more than it says. */
const MIN_HANG_WIDTH = 12;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SEPARATORS = new Set(["/", "\\", "?", "&", "#", "="]);
/** Styling and links are understood; any other escape or control character is not. */
const KNOWN_CODES = /\x1b\[[\d;:]*m|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const LINK = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

/** Cells of a word's first piece: up to a separator in the row's second half, else as much as fits. */
function pieceWidth(word: string, width: number): number {
  let cells = 0, best = 0;
  for (const { segment, index } of graphemes.segment(word)) {
    const next = cells + visibleWidth(segment);
    if (next > width) break;
    cells = next;
    const scheme = segment === "/" && (word.slice(index - 1, index + 2) === "://" || word.slice(index - 2, index) === ":/");
    if (SEPARATORS.has(segment) && !scheme && cells >= width / 2) best = cells;
  }
  return best || cells;
}

/** End a cut piece the way Pi ends a wrapped row: nothing drawn after it is underlined or linked. */
function closed(piece: string): string {
  const link = [...piece.matchAll(LINK)].at(-1)?.[1];
  return `${piece}${piece.includes("\x1b[") ? "\x1b[24m" : ""}${link ? "\x1b]8;;\x1b\\" : ""}`;
}

/** Whether rows spell `text` in order, with only whitespace dropped, and only between them. */
function spells(rows: readonly string[], text: string, width: number): boolean {
  let at = 0;
  for (const row of rows) {
    if (visibleWidth(row) > width) return false;
    const shown = stripTerminalSequences(row).trimEnd();
    if (!text.startsWith(shown, at)) {
      while (/\s/.test(text[at] ?? "")) at++;
      if (!text.startsWith(shown, at)) return false;
    }
    at += shown.length;
  }
  return !text.slice(at).trim();
}

/** Rows for a line holding a URL or path longer than the row; undefined when Pi's wrapping stands. */
export function breakPaths(line: string, width: number): string[] | undefined {
  if (width < MIN_WIDTH || !/[\\/]/.test(line)) return undefined;
  const cells = visibleWidth(line);
  if (cells <= width || cells > MAX_CELLS || CONTROL.test(line.replace(KNOWN_CODES, ""))) return undefined;
  const text = stripTerminalSequences(line);
  const long: { start: number; word: string }[] = [];
  for (const m of text.matchAll(/\S+/g)) {
    if (/[\\/]/.test(m[0]) && visibleWidth(m[0]) > width) long.push({ start: visibleWidth(text.slice(0, m.index)), word: m[0] });
  }
  if (!long.length) return undefined;
  const slice = (from: number, to: number) => sliceByColumn(line, from, to - from, true);
  const rows: string[] = [];
  let from = 0; // cells already in `rows`
  for (const { start, word } of long) {
    // As in Pi's wrapping, the text before it keeps its own rows and the long word starts the next.
    const before = stripTerminalSequences(slice(from, start)).trimEnd();
    if (before) rows.push(...wrapTextWithAnsi(slice(from, from + visibleWidth(before)), width));
    from = start;
    for (let rest = word; visibleWidth(rest) > width;) {
      const piece = pieceWidth(rest, width);
      if (!piece) return undefined;
      rows.push(closed(slice(from, from + piece)));
      from += piece;
      rest = stripTerminalSequences(sliceByColumn(rest, piece, visibleWidth(rest) - piece, true));
    }
  }
  rows.push(...wrapTextWithAnsi(slice(from, cells), width));
  return spells(rows, text, width) ? rows : undefined;
}

/** Pi's word wrap, with URLs and paths longer than the row broken after a separator. */
export function wrapDisplay(line: string, width: number): string[] {
  return breakPaths(line, width) ?? wrapTextWithAnsi(line, width);
}

/** A line of code: as it is when it fits, else wrapped with its continuations hanging under it. */
export function wrapCodeLine(line: string, width: number): string[] {
  const cells = visibleWidth(line);
  if (cells <= width) return [line];
  const lead = /^ */.exec(stripTerminalSequences(line))![0].length;
  const hang = Math.min(lead + 2, Math.floor(width / 3));
  if (width < MIN_HANG_WIDTH || cells > MAX_CELLS || lead >= width - hang) return wrapDisplay(line, width);
  // The indent is drawn apart, so a word too long for the row does not leave it alone on one.
  const apart = hang > lead;
  const rows = wrapDisplay(apart ? sliceByColumn(line, lead, cells - lead, true) : line, width - hang);
  return rows.map((row, i) => (i ? " ".repeat(hang) : apart ? " ".repeat(lead) : "") + row);
}
