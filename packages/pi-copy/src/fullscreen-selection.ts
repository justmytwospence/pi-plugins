// Mouse selection in Pi's fullscreen transcript copies the lines a message wrote, not the rows the
// screen had room for, and repeated clicks copy a paragraph, code block, address or whole message.
//
// Pi selects and copies by screen row, and its viewport takes mouse input before any extension
// listener sees it. This wraps the few TuiAltScreen methods that turn a selection into text and a
// click into a word or line; input, highlighting, scrolling and the clipboard stay Pi's. A click on a
// message's link opens it once it can no longer be the first half of a double click.
// They are private methods: when one is missing nothing is patched, and anything this cannot answer
// (another panel, a dialog, text whose wraps it cannot prove, an error here) gets Pi's own answer.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import { resolveClick } from "./click-target.ts";
import { LogicalDocument, type LogicalLine, cellToOffset, lineSegments, offsetInLine, offsetToCell, positionInLine } from "./copy-mode/logical.ts";
import { PRESETS, findAll } from "./copy-mode/text.ts";
import { plainRow, transcriptJoins } from "./copy-mode/wraps.ts";
import { type TranscriptView, primaryTranscriptView, transcriptDocument, transcriptViewBox } from "./transcript-viewport.ts";

const STATE = Symbol.for("pi-copy.fullscreen-selection.v1");

/** Pi's selection point: a row and terminal cell, of the scroll view's content or of the screen. */
interface Point { row: number; col: number; scrollView?: unknown; boundary?: boolean }
interface Range { start: Point; end: Point }
interface Layout { root?: unknown }

/** The private part of TuiAltScreen used here. */
interface Host {
  currentLayout?: Layout;
  selectionAnchor?: Point;
  selectionFocus?: Point;
  selectionGranularity?: string;
  selectionInitialRange?: Range;
  selectionDragged?: boolean;
  pressedUrl?: string;
  openUrl?: (url: string) => void;
  lastClick?: { row: number; scrollView?: unknown; timestamp?: number };
  handleSelectionMouseEvent(event: { button: number; release: boolean; x: number; y: number }): void;
  updateSelectionFocus(point: Point): void;
  getActiveSelectionText(): string | undefined;
  getSelectionBounds(): Range | undefined;
  getSelectionSourceLine(point: Point): string;
  getLineSelection(point: Point): Range;
  getWordSelection(point: Point): Range | undefined;
  getClickCount(point: Point, word: Range | undefined): number;
  applySelection(screen: string[], layout?: Layout): string[];
  resetTextSelection(): void;
}
const PATCHED = ["getActiveSelectionText", "getLineSelection", "getWordSelection", "getClickCount", "applySelection", "handleSelectionMouseEvent", "updateSelectionFocus", "resetTextSelection"] as const;
const USED = ["getSelectionBounds", "getSelectionSourceLine"] as const;
/** Pi's double-click window: a second press this long after the first still counts. */
const DOUBLE_CLICK_MS = 500;

interface State {
  active: boolean;
  /** Live installations, each with Pi's stable TUI reference (it outlives a renderer swap). */
  owners: Set<{ readonly tui: unknown }>;
  /** Drops links waiting to open in a transcript no installation owns any more. */
  prune(): void;
  restore(): void;
}

/** The transcript as drawn at one moment. */
interface Frame { view: TranscriptView; document: object; width: number; lines: Lines }

type Lines = readonly string[];
interface Mapping { view: unknown; document: object; width: number; from: number; to: number; doc: LogicalDocument }
/** Mappings by the frame they describe: Pi makes a new array of content lines when it re-renders. */
const mappings = new WeakMap<Lines, Mapping>();

const contentWidth = (layout: Layout | undefined, view: TranscriptView): number | undefined => {
  const width = transcriptViewBox({ currentLayout: layout }, view)?.rect?.width;
  return width === undefined ? undefined : Math.floor(view.getContentWidth(Math.floor(width)));
};

/** What is on screen now; reads the last layout and renders nothing. */
function currentFrame(host: Host, view: TranscriptView): Frame | undefined {
  const lines = transcriptViewBox(host, view)?.scrollContentLines;
  const document = transcriptDocument(view);
  const width = contentWidth(host.currentLayout, view);
  return lines && document && width ? { view, document, width, lines } : undefined;
}

/** Whether two frames show the same thing in rows `from` to `to` (inclusive). */
function sameFrame(a: Frame, b: Frame, from: number, to: number): boolean {
  if (a.view !== b.view || a.document !== b.document || a.width !== b.width) return false;
  if (a.lines === b.lines) return true;
  for (let row = from; row <= to; row++) {
    const x = a.lines[row], y = b.lines[row];
    if (x === undefined || y === undefined || (x !== y && plainRow(x) !== plainRow(y))) return false;
  }
  return true;
}

/** The transcript on screen as logical lines, read for rows `from` to `to` (inclusive). */
function selectionDocument(host: Host, view: TranscriptView, from: number, to: number): LogicalDocument | undefined {
  const frame = currentFrame(host, view);
  if (!frame) return undefined;
  const { lines, document, width } = frame;
  const known = mappings.get(lines);
  const same = known && known.view === view && known.document === document && known.width === width ? known : undefined;
  if (same && same.from <= from && same.to >= to) return same.doc;
  const range = { from: Math.min(from, same?.from ?? from), to: Math.max(to, same?.to ?? to) };
  const doc = new LogicalDocument(
    { length: lines.length, at: (row) => lines[row] === undefined ? undefined : plainRow(lines[row]) },
    transcriptJoins(document, width, lines.length, lines, [range.from, range.to + 1]),
  );
  mappings.set(lines, { view, document, width, ...range, doc });
  return doc;
}

/** The text of a selection from Pi's own, one piece per row, with the rows a wrap split joined. */
function joinRows(text: string, bounds: Range, doc: LogicalDocument): string {
  const rows = text.split("\n");
  if (rows.length !== bounds.end.row - bounds.start.row + 1) return text;
  let out = rows[0]!;
  for (let i = 1; i < rows.length; i++) {
    const join = doc.joins(bounds.start.row + i - 1);
    if (!join) { out += `\n${rows[i]}`; continue; }
    const rest = rows[i]!.slice(join.skip);
    // A selection that ends in a continuation's indent stops before the wrap.
    if (!rest && i === rows.length - 1) break;
    out += join.gap + rest;
  }
  return out;
}

/** The word, URL or path around a click when a wrap split it; undefined when Pi's answer stands. */
function wordAcrossWrap(host: Host, point: Point, line: LogicalLine, doc: LogicalDocument, native: Host["getWordSelection"]): Range | undefined {
  const rowText = (row: number) => doc.plain.at(row) ?? "";
  const part = line.parts[point.row - line.first]!;
  const col = cellToOffset(rowText(point.row), point.col);
  if (col < part.skip || col >= rowText(point.row).length) return undefined;
  const at = offsetInLine(line, { row: point.row, col });
  const crosses = (start: number, end: number) => lineSegments(line, start, end).length > 1;
  const covers = (preset: { pattern: Parameters<typeof findAll>[1]; filter?: (s: string) => boolean }) =>
    findAll([line.text], preset.pattern, preset.filter).find((m) => m.start <= at && at < m.end && crosses(m.start, m.end));
  let found: { start: number; end: number } | undefined = covers(PRESETS.url) ?? covers(PRESETS.path);
  if (!found) {
    // Pi's own idea of a word, asked about the whole line.
    const facade = Object.create(host, { getSelectionSourceLine: { value: () => line.text } }) as Host;
    const word = native.call(facade, { ...point, col: offsetToCell(line.text, at) });
    if (!word) return undefined;
    found = { start: cellToOffset(line.text, word.start.col), end: cellToOffset(line.text, word.end.col) };
    if (!crosses(found.start, found.end)) return undefined;
  }
  const start = positionInLine(line, found.start), end = lineSegments(line, found.start, found.end).at(-1)!;
  return {
    start: { ...point, row: start.row, col: offsetToCell(rowText(start.row), start.col) },
    end: { ...point, row: end.row, col: offsetToCell(rowText(end.row), end.end), boundary: true },
  };
}

function patch(proto: Host & { [STATE]?: State }): State | undefined {
  if (proto[STATE]) return proto[STATE];
  if (![...PATCHED, ...USED].every((name) => typeof proto[name] === "function")) return undefined;
  const native = Object.fromEntries(PATCHED.map((name) => [name, Object.getOwnPropertyDescriptor(proto, name)])) as Record<string, PropertyDescriptor | undefined>;
  if (!PATCHED.every((name) => native[name]?.configurable && typeof native[name]!.value === "function")) return undefined;
  const { getActiveSelectionText, getLineSelection, getWordSelection, getClickCount, applySelection, handleSelectionMouseEvent, updateSelectionFocus, resetTextSelection } =
    Object.fromEntries(PATCHED.map((name) => [name, native[name]!.value])) as Pick<Host, typeof PATCHED[number]>;

  /** The live transcript a point belongs to, when an installation still owns it. */
  const transcript = (host: Host, scrollView: unknown): TranscriptView | undefined => {
    if (!state.active || !scrollView || primaryTranscriptView(host) !== scrollView) return undefined;
    for (const owner of state.owners) if (primaryTranscriptView(owner.tui) === scrollView) return scrollView as TranscriptView;
    return undefined;
  };
  const attempt = <T>(work: () => T | undefined): T | undefined => { try { return work(); } catch { return undefined; } };
  /** Pi counts clicks by the word it found on the row, so a widened range remembers that one. */
  const clicked = new WeakMap<Range, Range>();
  /** What a selection was made against: its rows mean nothing once the text wraps differently. */
  const selectedAt = new WeakMap<Host, { view: unknown; width: number }>();
  /** The last press in the transcript, until its button is released. */
  const presses = new WeakMap<Host, { point: Point; count: number; frame: Frame }>();
  /** Hosts inside Pi's release handler. */
  const releasing = new WeakSet<Host>();
  /** Selections that stand for a source text, by Pi's initial range. */
  const sources = new WeakMap<Range, { text: string; frame: Frame }>();
  /** Clicked links waiting out the double-click window. */
  const links = new Map<Host, { timer: ReturnType<typeof setTimeout>; view: unknown; open(): void }>();

  const dropLink = (host: Host) => { clearTimeout(links.get(host)?.timer); links.delete(host); };
  /** Opens `url` unless a second click comes first, or the link is gone from where it was clicked. */
  const openLater = (host: Host, url: string, frame: Frame, point: Point, openUrl: (url: string) => void) => {
    dropLink(host);
    const open = () => {
      dropLink(host);
      attempt(() => {
        const view = transcript(host, frame.view);
        const now = view && currentFrame(host, view);
        if (now && sameFrame(frame, now, point.row, point.row) && piTui.getOsc8LinkAtColumn(now.lines[point.row]!, point.col) === url) openUrl.call(host, url);
      });
    };
    const timer = setTimeout(open, Math.max(0, (host.lastClick?.timestamp ?? Date.now()) + DOUBLE_CLICK_MS + 1 - Date.now()));
    timer.unref?.();
    links.set(host, { timer, view: frame.view, open });
  };
  /** Turns a finished double or triple click into the source it stands for. */
  const selectSource = (host: Host, point: Point) => {
    const press = presses.get(host);
    if (!press || (press.count !== 2 && press.count !== 3) || host.selectionDragged !== false) return;
    if (point.row !== press.point.row || point.col !== press.point.col || point.scrollView !== press.point.scrollView) return;
    const view = transcript(host, point.scrollView);
    const frame = view && currentFrame(host, view);
    if (!frame) return;
    const target = resolveClick(frame.document, frame.width, frame.lines, point, press.count);
    if (!target || !sameFrame(press.frame, frame, target.start.row, target.end.row)) return;
    const range: Range = { start: { ...point, ...target.start }, end: { ...point, ...target.end, boundary: true } };
    host.selectionAnchor = range.start;
    host.selectionFocus = range.end;
    host.selectionInitialRange = range;
    sources.set(range, { text: target.text, frame });
  };

  const wrappers: Pick<Host, typeof PATCHED[number]> = {
    getActiveSelectionText(this: Host) {
      const range = this.selectionInitialRange;
      const source = state.active && range ? sources.get(range) : undefined;
      if (source && range && this.selectionAnchor === range.start && this.selectionFocus === range.end) {
        const current = attempt(() => {
          const view = transcript(this, source.frame.view);
          const now = view && currentFrame(this, view);
          return !!now && sameFrame(source.frame, now, range.start.row, range.end.row);
        });
        if (current) return source.text;
        this.resetTextSelection();
        return undefined;
      }
      const text = getActiveSelectionText.call(this);
      if (!text?.includes("\n")) return text;
      return attempt(() => {
        const bounds = this.getSelectionBounds();
        const view = bounds && transcript(this, bounds.start.scrollView);
        const doc = view && selectionDocument(this, view, bounds!.start.row, bounds!.end.row);
        return doc && joinRows(text, bounds!, doc);
      }) ?? text;
    },
    getLineSelection(this: Host, point) {
      return attempt(() => {
        const view = transcript(this, point.scrollView);
        const line = view && selectionDocument(this, view, point.row, point.row)?.line(point.row);
        if (!line || line.first === line.last) return undefined;
        return { start: getLineSelection.call(this, { ...point, row: line.first }).start, end: getLineSelection.call(this, { ...point, row: line.last }).end };
      }) ?? getLineSelection.call(this, point);
    },
    getWordSelection(this: Host, point) {
      const word = getWordSelection.call(this, point);
      if (!word) return word;
      return attempt(() => {
        // Pi asks on every press. Only a repeated one, or a word selection being extended, needs more.
        const repeated = this.lastClick?.row === point.row && this.lastClick.scrollView === point.scrollView;
        if (!repeated && !(this.selectionGranularity === "word" && this.selectionInitialRange)) return undefined;
        const view = transcript(this, point.scrollView);
        const doc = view && selectionDocument(this, view, point.row, point.row);
        const line = doc?.line(point.row);
        if (!doc || !line || line.first === line.last) return undefined;
        const whole = wordAcrossWrap(this, point, line, doc, getWordSelection);
        if (whole) clicked.set(whole, word);
        return whole;
      }) ?? word;
    },
    getClickCount(this: Host, point, word) {
      const count = getClickCount.call(this, point, (word && clicked.get(word)) ?? word);
      attempt(() => {
        // A second click takes the link back; a click elsewhere leaves nothing to wait for.
        if (count === 1) links.get(this)?.open(); else dropLink(this);
      });
      presses.delete(this);
      attempt(() => {
        const view = transcript(this, point.scrollView);
        const frame = view && currentFrame(this, view);
        if (frame) presses.set(this, { point, count, frame });
      });
      return count;
    },
    handleSelectionMouseEvent(this: Host, event) {
      if (!event.release) return handleSelectionMouseEvent.call(this, event);
      const press = presses.get(this), url = this.pressedUrl, openUrl = this.openUrl;
      const link = attempt(() => {
        if (!press || press.count !== 1 || !url || typeof openUrl !== "function" || this.selectionDragged !== false) return undefined;
        if (!Object.getOwnPropertyDescriptor(this, "openUrl")?.writable) return undefined;
        const view = transcript(this, press.point.scrollView);
        const frame = view && currentFrame(this, view);
        const { point } = press;
        return frame && resolveClick(frame.document, frame.width, frame.lines, point, 1)?.text === url ? { frame, point } : undefined;
      });
      const deferred = (target: string) => openLater(this, target, link!.frame, link!.point, openUrl!);
      releasing.add(this);
      if (link) this.openUrl = deferred;
      try { return handleSelectionMouseEvent.call(this, event); } finally {
        if (link && this.openUrl === deferred) this.openUrl = openUrl;
        releasing.delete(this);
        presses.delete(this);
      }
    },
    updateSelectionFocus(this: Host, point) {
      updateSelectionFocus.call(this, point);
      if (releasing.has(this)) attempt(() => selectSource(this, point));
    },
    resetTextSelection(this: Host) {
      presses.delete(this);
      dropLink(this);
      resetTextSelection.call(this);
    },
    applySelection(this: Host, screen, layout = this.currentLayout) {
      attempt(() => {
        const anchor = this.selectionAnchor;
        if (!state.active || !anchor?.scrollView) { selectedAt.delete(this); return; }
        const view = anchor.scrollView as TranscriptView;
        let before = selectedAt.get(this);
        if (before && before.view !== view) before = undefined;
        if (!before) {
          // Pi still holds the frame the press was made on.
          if (!transcript(this, view)) return;
          const width = contentWidth(this.currentLayout, view);
          if (width === undefined) return;
          before = { view, width };
        }
        const primary = (layout as { primaryScrollView?: unknown } | undefined)?.primaryScrollView;
        if ((primary !== undefined && primary !== view) || contentWidth(layout, view) !== before.width) {
          selectedAt.delete(this);
          this.resetTextSelection();
        } else selectedAt.set(this, before);
      });
      return applySelection.call(this, screen, layout);
    },
  };

  const state: State = {
    active: true,
    owners: new Set(),
    prune() {
      for (const [host, link] of [...links]) if (!attempt(() => transcript(host, link.view))) dropLink(host);
    },
    restore() {
      state.active = false; // A later wrapper may still call ours.
      for (const host of [...links.keys()]) dropLink(host);
      for (const name of PATCHED) if (proto[name] === wrappers[name]) Object.defineProperty(proto, name, native[name]!);
      if (proto[STATE] === state) delete proto[STATE];
    },
  };
  try {
    for (const name of PATCHED) Object.defineProperty(proto, name, { ...native[name], value: wrappers[name] });
    proto[STATE] = state;
  } catch {
    state.restore();
    return undefined;
  }
  return state;
}

/** Pi's stable TUI reference, read through a widget that is gone again at once. */
function readTui(ui: ExtensionContext["ui"]): unknown {
  const key = "pi-copy-selection-probe";
  let tui: unknown;
  try {
    ui.setWidget(key, (host) => {
      tui = host;
      return { render: () => [], invalidate: () => undefined };
    });
  } finally {
    ui.setWidget(key, undefined);
  }
  return tui;
}

/** Join wrapped rows in Pi's fullscreen mouse selection until the returned function is called. */
export function installSelection(ui: ExtensionContext["ui"]): () => void {
  try {
    const proto = (piTui as { TuiAltScreen?: { prototype: unknown } }).TuiAltScreen?.prototype;
    const tui = proto ? readTui(ui) : undefined;
    const state = tui ? patch(proto as Host) : undefined;
    if (!state) return () => undefined;
    const owner = { tui };
    state.owners.add(owner);
    return () => {
      if (!state.owners.delete(owner)) return;
      if (state.owners.size) state.prune(); else state.restore();
    };
  } catch {
    return () => undefined;
  }
}
