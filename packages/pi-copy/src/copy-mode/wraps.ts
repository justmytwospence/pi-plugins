// Which rows of the transcript a soft wrap split, so a yank joins them back into the line the
// message wrote instead of copying a line break wherever the screen ran out of columns.
//
// Pi's Text and Markdown leaves wrap each line of their own text at the width they are given, and
// the rendered rows do not say which breaks were wraps. A throwaway copy of the leaf is rendered
// again at a width its longest source line fits in, so every source line is one row; a run of
// narrow rows that joins back into exactly one of those rows was one line. Anything that does not
// come back that way (tables laid out by width, quote borders, truncated text, components that are
// not plain text leaves) keeps its hard breaks, which is how every row was copied before.
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

/**
 * A soft wrap between two rows: `gap` is the whitespace the wrap dropped, `skip` how many leading
 * characters of the second row the wrap added (continuation indent, a quote's border).
 */
export interface Join { gap: string; skip: number }
/** The soft wrap between `row` and `row + 1`; undefined for a real line break. */
export type Joins = (row: number) => Join | undefined;

export const HARD: Joins = () => undefined;

export type Renderable = { render(width: number): string[] };
export type TextLeaf = Renderable & { text: string; paddingX: number };
interface Leaf { start: number; rows: readonly string[]; node: TextLeaf; width: number }

/** Room for the indentation a list, quote or code block adds to a line. */
const WIDE_INDENT = 16;
/** Leaves with longer lines (minified output and the like) keep their hard breaks. */
const MAX_WIDE = 4000;
/** Cells a wide render may cost (its width times the leaf's rows) before the leaf keeps its hard breaks. */
const MAX_WIDE_CELLS = 2_000_000;
/** pi-prose-width's per-instance opt-out: without it the wide render wraps at the prose measure too. */
const PROSE_WIDTH_SKIP = Symbol.for("pi-prose-width.skip");

/** A rendered row as text: no styling, links or prompt markers, no padding at its end. */
export const plainRow = (line: string) => stripTerminalSequences(line).replace(/\s+$/u, "");
export const renderable = (value: unknown): value is Renderable =>
  !!value && typeof value === "object" && typeof (value as Renderable).render === "function";
export const isTextLeaf = (value: Renderable): value is TextLeaf => {
  const node = value as Partial<TextLeaf> & { children?: unknown };
  return typeof node.text === "string" && typeof node.paddingX === "number" && !Array.isArray(node.children);
};
export const sameRows = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((line, i) => line === b[i] || plainRow(line) === plainRow(b[i]!));

type Picker<T> = (node: Renderable, rows: string[], start: number, width: number) => T | "skip" | undefined;

/**
 * Renders the tree at `width` and collects what `pick` recognizes, with the row it starts on. A pick
 * or "skip" ends the descent there; anything outside `range` is not looked into. Throws past its limits.
 */
function collectRows<T extends object>(document: Renderable, width: number, range: readonly [number, number] | undefined, pick: Picker<T>): { total: number; found: T[] } {
  const found: T[] = [];
  let visited = 0;
  const walk = (node: Renderable, w: number, start: number, depth: number): string[] => {
    if (depth > 32 || ++visited > 20_000) throw new RangeError("Transcript tree limit");
    const rows = node.render(w);
    if (!Array.isArray(rows)) throw new TypeError("Invalid render");
    if (range && (start >= range[1] || start + rows.length <= range[0])) return rows;
    const picked = pick(node, rows, start, w);
    if (picked === "skip") return rows;
    if (picked) { found.push(picked); return rows; }
    const raw = node as { children?: unknown; child?: unknown };
    const children = Array.isArray(raw.children) ? raw.children : renderable(raw.child) ? [raw.child] : undefined;
    if (!children?.length || !children.every(renderable)) return rows;
    // Only a node that draws exactly its children's rows, one after another, passes its children's
    // offsets on; anything else (padding, borders, transforms) is opaque.
    const mark = found.length;
    const composed: string[] = [];
    for (const child of children) for (const row of walk(child, w, start + composed.length, depth + 1)) composed.push(row);
    if (!sameRows(composed, rows)) found.length = mark;
    return rows;
  };
  return { total: walk(document, width, 0, 0).length, found };
}

export interface MessageRows { node: object; start: number; rows: readonly string[] }

/** The user or assistant message drawn at `row`, when it still draws the rows on screen (`expected`). */
export function messageAtRow(document: unknown, width: number, expected: readonly string[], row: number): MessageRows | undefined {
  if (!renderable(document)) return undefined;
  try {
    const { found } = collectRows<MessageRows>(document, width, [row, row + 1], (node, rows, start) => {
      const name = node.constructor?.name;
      if (name === "UserMessageComponent" || name === "AssistantMessageComponent") return { node, start, rows };
      // Tool cards and panels may hold components that only look like a message.
      return name === "Container" ? undefined : "skip";
    });
    const message = found[0];
    return found.length === 1 && message && sameRows(message.rows, expected.slice(message.start, message.start + message.rows.length)) ? message : undefined;
  } catch { return undefined; }
}

/**
 * Soft wraps of the document Pi's transcript view renders at `width`. Finding the text leaves is
 * cheap (renders are cached); the wide render of a leaf happens only when a yank reaches its rows,
 * from a copy taken now, so a message that streams on meanwhile does not change the answer.
 * `expected` holds the rows on screen: rows the document no longer draws there have no known wraps.
 * `range` (first row, row after the last) leaves everything outside it unread and hard.
 */
export function transcriptJoins(document: unknown, width: number, total: number, expected?: readonly string[], range?: readonly [number, number]): Joins {
  let leaves: Leaf[];
  try {
    if (!renderable(document)) return HARD;
    const walked = collectRows<Leaf>(document, width, range, (node, rows, start, w) => isTextLeaf(node) ? { start, rows, node: throwaway(node), width: w } : undefined);
    if (walked.total !== total && !expected) return HARD;
    leaves = walked.found;
  } catch { return HARD; }
  const drawn = (leaf: Leaf, at: number) => {
    if (!expected) return true;
    const row = expected[leaf.start + at];
    return row !== undefined && (row === leaf.rows[at] || plainRow(row) === plainRow(leaf.rows[at]!));
  };
  const memo = new Map<Leaf, readonly (Join | undefined)[]>();
  return (row) => {
    // Leaves are recorded in row order; find the last that starts at or before `row`.
    let lo = 0, hi = leaves.length - 1, found: Leaf | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (leaves[mid]!.start <= row) { found = leaves[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    if (!found || row + 1 >= found.start + found.rows.length) return undefined;
    let joins = memo.get(found);
    if (!joins) memo.set(found, joins = leafJoins(found));
    const at = row - found.start;
    return joins[at] && drawn(found, at) && drawn(found, at + 1) ? joins[at] : undefined;
  };
}

/** A copy of `leaf` with empty render caches, so rendering it leaves the original's caches alone. */
export function throwaway(leaf: TextLeaf, skipProseWidth = true): TextLeaf {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(leaf)), leaf) as TextLeaf & Record<PropertyKey, unknown>;
  for (const key of ["cachedText", "cachedWidth", "cachedLines", "blocks"]) if (key in copy) copy[key] = undefined;
  if (copy.options && typeof copy.options === "object") copy.options = { ...copy.options };
  if (skipProseWidth) copy[PROSE_WIDTH_SKIP] = true;
  return copy;
}

function leafJoins({ node, rows, width }: Leaf): readonly (Join | undefined)[] {
  try {
    const pad = Math.max(0, Math.floor(node.paddingX));
    const longest = Math.max(0, ...node.text.replace(/\t/g, "   ").split("\n").map((l) => visibleWidth(l)));
    const wideWidth = Math.max(width, longest + pad * 2 + WIDE_INDENT);
    if (wideWidth > MAX_WIDE || wideWidth * rows.length > MAX_WIDE_CELLS) return [];
    const wide = node.render(wideWidth);
    if (!Array.isArray(wide)) return [];
    return alignJoins(rows.map(plainRow), wide.map(plainRow));
  } catch { return []; }
}

/**
 * Joins between consecutive `narrow` rows, found by matching runs of them against `wide` rows:
 * a run whose rows, continuation indent dropped, spell one wide row with only the whitespace
 * between them missing was one line. Where the two renders disagree, both skip to their next
 * blank row and the rows in between stay hard.
 */
export function alignJoins(narrow: readonly string[], wide: readonly string[]): (Join | undefined)[] {
  const joins: (Join | undefined)[] = new Array(narrow.length).fill(undefined);
  const blank = (rows: readonly string[], i: number) => !rows[i]!.trim();
  let n = 0, w = 0;
  while (n < narrow.length && w < wide.length) {
    if (blank(narrow, n) && blank(wide, w)) { n++; w++; continue; }
    if (blank(wide, w)) { w++; continue; }
    // An indented word too long for the row starts on the next one, leaving its indent alone here.
    if (blank(narrow, n) && !/^\s/u.test(wide[w]!)) { n++; continue; }
    const run = matchRun(narrow, n, wide[w]!);
    if (run) {
      for (let i = 0; i < run.length; i++) joins[n + i] = run[i];
      n += run.length + 1;
      w++;
      continue;
    }
    if (blank(narrow, n)) { n++; continue; }
    while (n < narrow.length && !blank(narrow, n)) n++;
    while (w < wide.length && !blank(wide, w)) w++;
  }
  return joins;
}

/** The joins of the narrow rows from `start` that spell `line`, or undefined when they do not. */
function matchRun(narrow: readonly string[], start: number, line: string): Join[] | undefined {
  const first = narrow[start]!;
  if (!line.startsWith(first)) return undefined;
  const joins: Join[] = [];
  // A quote's border starts every row it wraps onto again; the wide row draws it once.
  const gutter = /^[\s│]*/u.exec(first)![0];
  let at = first.length;
  for (let row = start + 1; at < line.length; row++) {
    if (row >= narrow.length) return undefined;
    const raw = narrow[row]!;
    const text = (gutter.trim() && raw.startsWith(gutter) ? raw.slice(gutter.length) : raw).trimStart();
    if (!text) return undefined;
    let next = at;
    while (next < line.length && /\s/u.test(line[next]!)) next++;
    if (!line.startsWith(text, next)) return undefined;
    joins.push({ gap: line.slice(at, next), skip: raw.length - text.length });
    at = next + text.length;
  }
  return joins;
}
