// Copy mode: a full-screen, vim-style view of a frozen transcript snapshot (snapshot.ts), like
// herdr's or tmux's copy mode but over Pi's whole fullscreen history. Motions, incremental search
// with every match highlighted, visual selection and yank, copycat-style presets, thumbs-style
// hints, jumps between prompts, tool calls and errors, and Enter to scroll Pi to the spot.
//
// The cursor and scrolling count screen rows. Searches, hints, word motions, line ends and whole-line
// yanks work on logical lines (logical.ts), so a line Pi wrapped to fit reads as the line it is.
import { decodeKittyPrintable, isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Block, Snapshot } from "./snapshot.ts";
import { LogicalDocument, type LogicalLine, cellToOffset, graphemeRange, lineSegments, offsetInLine, offsetToCell, positionInLine } from "./logical.ts";
import {
  type Match, type Pattern, type Pos, type PresetName,
  PRESETS, compile, extract, findAll, firstNonBlank, hintCandidates, hintLabels, nextMatch, quote, wordAt, wordBackward, wordEnd, wordForward,
} from "./text.ts";

export interface CopyModeTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface CopyModeActions {
  copy(text: string): Promise<void>;
  /** Put text into Pi's editor. */
  insert(text: string): void;
  /** Close copy mode; `row` scrolls Pi's transcript so that line is at the top. */
  done(result?: { row: number }): void;
  requestRender(): void;
}

type Mode = "normal" | "visual" | "vline" | "search" | "hint";

const SGR = {
  match: (s: string) => `\x1b[7m${s}\x1b[27m`,
  current: (s: string) => `\x1b[30;43m${s}\x1b[39;49m`,
  select: (s: string) => `\x1b[30;46m${s}\x1b[39;49m`,
  cursor: (s: string) => `\x1b[7m${s}\x1b[27m`,
  hint: (s: string) => `\x1b[1;30;43m${s}\x1b[22;39;49m`,
};

/** Two-letter labels run out here (26 x 26). */
const MAX_HINTS = 676;

interface Search {
  pattern: Pattern;
  /** Where the cursor lands on each match, as a logical line and offset. */
  matches: Match[];
  /** What to highlight on a screen row; `index` is the match it belongs to. */
  rows: Map<number, { start: number; end: number; index: number }[]>;
  forward: boolean;
  label: string;
  current?: number;
}

/** Something to pick: all of its text, the pieces of it on screen and the piece its label sits on. */
interface ScreenHint { text: string; label: string; segments: Match[]; at: Match }

/** Searches of this Pi process, newest last, shared by every copy mode opened. */
const history: string[] = [];
const remember = (q: string) => {
  const i = history.indexOf(q);
  if (i >= 0) history.splice(i, 1);
  history.push(q);
  if (history.length > 100) history.shift();
};

export class CopyModeView {
  private readonly plain: string[];
  private readonly doc: LogicalDocument;
  cursor: Pos;
  top: number;
  mode: Mode = "normal";
  private anchor: Pos = { row: 0, col: 0 };
  private pending = "";
  private count = "";
  /** The cell `j` and `k` keep to. */
  private wantCell = 0;
  private search: Search | undefined;
  private input = { text: "", forward: true, historyIndex: -1, from: { row: 0, col: 0 }, top: 0 };
  private hints: ScreenHint[] = [];
  private hintTyped = "";
  private hintInsert = false;
  message = "";

  constructor(
    private readonly snap: Snapshot,
    private readonly theme: CopyModeTheme,
    private readonly rows: () => number,
    private readonly actions: CopyModeActions,
    options: { search?: "forward" | "backward" } = {},
  ) {
    this.plain = snap.plain.length ? snap.plain : [""];
    this.doc = new LogicalDocument(this.plain, snap.joins);
    const height = this.height();
    // Open where Pi was looking: the cursor on the last line of that screen.
    this.top = Math.max(0, Math.min(snap.scrollTop, this.plain.length - height));
    const visibleEnd = snap.viewportHeight > 0 ? snap.scrollTop + snap.viewportHeight - 1 : this.plain.length - 1;
    this.cursor = { row: Math.max(0, Math.min(this.plain.length - 1, visibleEnd, this.top + height - 1)), col: 0 };
    this.cursor.col = firstNonBlank(this.plain[this.cursor.row]!);
    this.reveal();
    if (options.search) this.startSearch(options.search === "forward");
  }

  [Symbol.for("pi-plugins.input-context.v1")]() {
    return this.mode === "search" ? "filter" : "viewer";
  }

  private height(): number {
    return Math.max(3, this.rows() - 2);
  }

  // --- movement -----------------------------------------------------------------------------

  /** A column on the row's text, at the start of a character. */
  private clampCol(row: number, col: number): number {
    const text = this.plain[row] ?? "";
    return graphemeRange(text, Math.max(0, Math.min(col, Math.max(0, text.length - 1))))[0];
  }

  private moveTo(pos: Pos, keepCol = false): void {
    const row = Math.max(0, Math.min(this.plain.length - 1, pos.row));
    const text = this.plain[row] ?? "";
    this.cursor = { row, col: this.clampCol(row, keepCol ? cellToOffset(text, this.wantCell) : pos.col) };
    if (!keepCol) this.wantCell = offsetToCell(text, this.cursor.col);
    this.reveal();
  }

  /** `h` and `l`: whole characters, on this row only. */
  private moveChars(by: number): void {
    const text = this.plain[this.cursor.row] ?? "";
    let col = this.cursor.col;
    for (let i = Math.abs(by); i > 0; i--) {
      const next = by > 0 ? graphemeRange(text, col)[1] : col > 0 ? graphemeRange(text, col - 1)[0] : 0;
      if (next === col || next >= text.length) break;
      col = next;
    }
    this.moveTo({ row: this.cursor.row, col });
  }

  /** A word motion over logical lines, `n` times. */
  private moveWords(motion: typeof wordForward, big: boolean, n: number): void {
    const lines = this.doc.lines;
    const screen = (p: Pos) => { const s = this.doc.screen(p); return { row: s.row, col: this.clampCol(s.row, s.col) }; };
    let p = this.doc.at(this.cursor);
    for (let i = 0; i < n; i++) {
      const from = screen(p);
      // A stop inside the character the cursor is on (a combining accent) is no move: go on from it.
      for (let to = from; to.row === from.row && to.col === from.col; to = screen(p)) {
        const next = motion(lines, p, big);
        if (next.row === p.row && next.col === p.col) break;
        p = next;
      }
    }
    this.moveTo(screen(p));
  }

  /** The last row of the `n`th logical line from the cursor's. */
  private lineEnd(n: number): number {
    let last = this.doc.line(this.cursor.row).last;
    for (let i = 1; i < n && last + 1 < this.plain.length; i++) last = this.doc.line(last + 1).last;
    return last;
  }

  /** Keep the cursor on screen, scrolling as little as possible. */
  private reveal(): void {
    const h = this.height();
    if (this.cursor.row < this.top) this.top = this.cursor.row;
    if (this.cursor.row >= this.top + h) this.top = this.cursor.row - h + 1;
    this.top = Math.max(0, Math.min(this.top, Math.max(0, this.plain.length - h)));
  }

  private scroll(by: number, moveCursor: boolean): void {
    const h = this.height();
    const max = Math.max(0, this.plain.length - h);
    const before = this.top;
    this.top = Math.max(0, Math.min(max, this.top + by));
    if (moveCursor) this.moveTo({ row: this.cursor.row + (this.top - before || by), col: 0 }, true);
    else if (this.cursor.row < this.top || this.cursor.row >= this.top + h) {
      this.moveTo({ row: Math.max(this.top, Math.min(this.top + h - 1, this.cursor.row)), col: 0 }, true);
    }
  }

  private jumpBlock(test: (b: Block) => boolean, forward: boolean, n: number): void {
    const blocks = this.snap.blocks.filter(test);
    let row = this.cursor.row;
    for (let i = 0; i < n; i++) {
      const next = forward ? blocks.find((b) => b.start > row) : [...blocks].reverse().find((b) => b.start < row);
      if (!next) { if (i === 0) this.message = forward ? "No next one" : "No previous one"; break; }
      row = next.start;
    }
    if (row !== this.cursor.row) {
      this.moveTo({ row, col: firstNonBlank(this.plain[row]!) });
      // Show the block from its first line.
      this.top = Math.max(0, Math.min(row, Math.max(0, this.plain.length - this.height())));
    }
  }

  private paragraph(forward: boolean, n: number): void {
    let row = this.cursor.row;
    for (let i = 0; i < n; i++) {
      row += forward ? 1 : -1;
      while (row > 0 && row < this.plain.length - 1 && !(this.plain[row]!.trim() === "" && this.plain[row - (forward ? 1 : -1)]!.trim() !== "")) row += forward ? 1 : -1;
    }
    this.moveTo({ row, col: 0 });
  }

  // --- search -------------------------------------------------------------------------------

  private setSearch(pattern: Pattern, forward: boolean, label: string, filter?: (s: string) => boolean): void {
    const matches: Match[] = [];
    const rows: Search["rows"] = new Map();
    for (const m of findAll(this.doc.lines, pattern, filter)) {
      const segments = this.doc.segments(m);
      const first = segments[0];
      if (!first) continue; // only whitespace a wrap dropped: nothing to show or land on
      const landing = this.doc.at({ row: first.row, col: this.clampCol(first.row, first.start) });
      for (const s of segments) {
        const spans = rows.get(s.row) ?? [];
        spans.push({ start: s.start, end: s.end, index: matches.length });
        rows.set(s.row, spans);
      }
      matches.push({ row: m.row, start: landing.col, end: m.end });
    }
    this.search = { pattern, matches, rows, forward, label };
  }

  private goMatch(forward: boolean, n = 1, from: Pos = this.cursor): boolean {
    const s = this.search;
    if (!s) { this.message = "No previous search"; return false; }
    if (!s.matches.length) { this.message = `Pattern not found: ${s.label}`; s.current = undefined; return false; }
    let pos = this.doc.at(from);
    let wrapped = false;
    let index = -1;
    for (let i = 0; i < n; i++) {
      const next = nextMatch(s.matches, pos, forward)!;
      wrapped ||= next.wrapped;
      index = next.index;
      const m = s.matches[index]!;
      pos = { row: m.row, col: m.start };
    }
    s.current = index;
    this.moveTo(this.doc.screen(pos));
    this.message = wrapped ? (forward ? "search hit BOTTOM, continuing at TOP" : "search hit TOP, continuing at BOTTOM") : "";
    return true;
  }

  private startSearch(forward: boolean): void {
    this.mode = "search";
    this.input = { text: "", forward, historyIndex: history.length, from: { ...this.cursor }, top: this.top };
    this.message = "";
  }

  /** Incremental: each keystroke searches from where `/` was pressed. */
  private updateIncremental(): void {
    this.cursor = { ...this.input.from };
    this.top = this.input.top;
    const pattern = compile(this.input.text);
    if (!pattern) { this.search = undefined; return; }
    this.setSearch(pattern, this.input.forward, this.input.text);
    if (this.search!.matches.length) this.goMatch(this.input.forward, 1, this.input.from);
    this.message = "";
  }

  private handleSearchInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.cursor = { ...this.input.from };
      this.top = this.input.top;
      this.mode = "normal";
      return;
    }
    if (matchesKey(data, "enter")) {
      this.mode = "normal";
      if (!this.input.text) {
        // An empty search repeats the last one, as in vim.
        const last = history[history.length - 1];
        if (last) { this.input.text = last; this.updateIncremental(); }
      }
      if (this.input.text) remember(this.input.text);
      if (this.search && !this.search.matches.length) this.message = `Pattern not found: ${this.input.text}`;
      return;
    }
    if (matchesKey(data, "backspace")) {
      if (!this.input.text) { this.mode = "normal"; return; }
      this.input.text = this.input.text.slice(0, -1);
    } else if (matchesKey(data, "ctrl+u")) {
      this.input.text = "";
    } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
      const i = Math.max(0, Math.min(history.length, this.input.historyIndex + (matchesKey(data, "up") ? -1 : 1)));
      this.input.historyIndex = i;
      this.input.text = history[i] ?? "";
    } else {
      const ch = printable(data);
      if (ch === undefined) return;
      this.input.text += ch;
    }
    this.updateIncremental();
  }

  // --- hints --------------------------------------------------------------------------------

  private startHints(): void {
    const bottom = Math.min(this.plain.length, this.top + this.height());
    const found: { text: string; segments: Match[] }[] = [];
    for (let row = this.top; row < bottom;) {
      const line = this.doc.line(row);
      for (const c of hintCandidates([line.text], 0, 1)) {
        const segments = lineSegments(line, c.start, c.end).filter((s) => s.row >= this.top && s.row < bottom);
        if (segments.length) found.push({ text: c.text, segments });
      }
      row = line.last + 1;
    }
    // Each text once, where its label fits: a label is one or two cells wide.
    const pick = (cells: number) => {
      const seen = new Set<string>();
      return found.flatMap(({ text, segments }) => {
        const at = segments.find((s) => visibleWidth(this.plain[s.row]!.slice(s.start, s.end)) >= cells);
        if (!at || seen.has(text)) return [];
        seen.add(text);
        return [{ text, segments, at }];
      });
    };
    let picks = pick(1);
    if (hintLabels(picks.length)[0]?.length === 2) picks = pick(2).slice(0, MAX_HINTS);
    if (!picks.length) { this.message = "Nothing to pick on screen"; return; }
    const labels = hintLabels(picks.length);
    this.hints = picks.map((p, i) => ({ ...p, label: labels[i]! }));
    this.mode = "hint";
    this.hintTyped = "";
    this.hintInsert = false;
  }

  private handleHint(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { this.mode = "normal"; return; }
    const ch = printable(data);
    if (!ch || !/^[a-z]$/i.test(ch)) return;
    this.hintInsert ||= ch !== ch.toLowerCase();
    this.hintTyped += ch.toLowerCase();
    const exact = this.hints.find((h) => h.label === this.hintTyped);
    if (exact) {
      this.mode = "normal";
      if (this.hintInsert) { this.actions.insert(exact.text); this.actions.done(); return; }
      this.yank(exact.text);
      return;
    }
    if (!this.hints.some((h) => h.label.startsWith(this.hintTyped))) { this.mode = "normal"; this.message = "No such hint"; }
  }

  // --- yank ---------------------------------------------------------------------------------

  private yank(text: string, after?: () => void): void {
    if (!text) { this.message = "Nothing to copy"; return; }
    const lines = text.split("\n").length;
    this.message = "Copying…";
    this.actions.copy(text).then(
      () => { this.message = `Copied ${lines} line${lines === 1 ? "" : "s"}, ${text.length} chars`; after?.(); this.actions.requestRender(); },
      (e: unknown) => { this.message = `Copy failed: ${e instanceof Error ? e.message : String(e)}`; this.actions.requestRender(); },
    );
  }

  /** Both ends of the visual selection in reading order, whole logical lines in line-wise mode. */
  private selected(): [Pos, Pos] {
    if (this.mode === "vline") return this.doc.bounds(this.anchor, this.cursor);
    return [this.anchor, this.cursor].sort((a, b) => a.row - b.row || a.col - b.col) as [Pos, Pos];
  }

  private selection(): string {
    const [start, end] = this.selected();
    return extract(this.plain, start, end, this.mode === "vline", this.snap.joins);
  }

  /** `n` whole logical lines from the cursor's. */
  private wholeLines(n = 1): string {
    return extract(this.plain, { row: this.doc.line(this.cursor.row).first, col: 0 }, { row: this.lineEnd(n), col: 0 }, true, this.snap.joins);
  }

  // --- input --------------------------------------------------------------------------------

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    if (this.mode === "search") this.handleSearchInput(data);
    else if (this.mode === "hint") this.handleHint(data);
    else this.handleNormal(data);
    this.actions.requestRender();
  }

  private handleNormal(data: string): void {
    const visual = this.mode === "visual" || this.mode === "vline";
    const ch = printable(data);
    const n = Math.max(1, Number(this.count) || 1);
    const hadCount = this.count !== "";
    if (ch && /[0-9]/.test(ch) && !this.pending && (ch !== "0" || this.count)) { this.count += ch; return; }
    this.message = "";
    const pending = this.pending;
    this.pending = "";
    this.count = "";

    if (pending === "g") {
      if (ch === "g") this.moveTo({ row: hadCount ? n - 1 : 0, col: 0 });
      else if (ch === "u" || ch === "f" || ch === "h" || ch === "e") this.preset(({ u: "url", f: "path", h: "hash", e: "error" } as const)[ch]);
      return;
    }
    if (pending === "[" || pending === "]") {
      const forward = pending === "]";
      if (ch === pending) this.jumpBlock((b) => b.kind === "user", forward, n);
      else if (ch === "t") this.jumpBlock((b) => b.kind === "tool" || b.kind === "bash", forward, n);
      else if (ch === "e") this.jumpBlock((b) => b.error, forward, n);
      else if (ch === "m") this.jumpBlock((b) => b.kind === "assistant", forward, n);
      return;
    }
    if (pending === "y") {
      if (ch === "y") this.yank(this.wholeLines(n));
      return;
    }

    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      if (visual) { this.mode = "normal"; return; }
      if (matchesKey(data, "ctrl+c") || !this.search) { this.actions.done(); return; }
      this.search = undefined; // first Esc clears the highlights, as :noh
      return;
    }
    if (ch === "q") { this.actions.done(); return; }
    if (matchesKey(data, "enter")) {
      // Pi's viewport is shorter than this view: put the cursor's line a third of the way down it.
      const viewport = this.snap.viewportHeight || this.height();
      this.actions.done({ row: Math.max(0, this.cursor.row - Math.floor(viewport / 3)) });
      return;
    }

    const h = this.height();
    const row = this.cursor.row;
    const line: LogicalLine = this.doc.line(row);
    if (ch === "j" || matchesKey(data, "down")) this.moveTo({ row: row + n, col: 0 }, true);
    else if (ch === "k" || matchesKey(data, "up")) this.moveTo({ row: row - n, col: 0 }, true);
    else if (ch === "h" || matchesKey(data, "left")) this.moveChars(-n);
    else if (ch === "l" || matchesKey(data, "right")) this.moveChars(n);
    else if (ch === "0" || matchesKey(data, "home")) this.moveTo({ row: line.first, col: 0 });
    else if (ch === "^") this.moveTo(positionInLine(line, firstNonBlank(line.text)));
    else if (ch === "$" || matchesKey(data, "end")) this.moveTo({ row: line.last, col: Infinity });
    else if (ch === "w" || ch === "W") this.moveWords(wordForward, ch === "W", n);
    else if (ch === "b" || ch === "B") this.moveWords(wordBackward, ch === "B", n);
    else if (ch === "e" || ch === "E") this.moveWords(wordEnd, ch === "E", n);
    else if (ch === "G") this.moveTo({ row: hadCount ? n - 1 : this.plain.length - 1, col: 0 });
    else if (ch === "H") this.moveTo({ row: this.top + (hadCount ? n - 1 : 0), col: 0 });
    else if (ch === "M") this.moveTo({ row: this.top + Math.floor(Math.min(h, this.plain.length - this.top) / 2), col: 0 });
    else if (ch === "L") this.moveTo({ row: Math.min(this.plain.length, this.top + h) - (hadCount ? n : 1), col: 0 });
    else if (ch === "{" || ch === "}") this.paragraph(ch === "}", n);
    else if (matchesKey(data, "ctrl+d")) this.scroll(Math.floor(h / 2) * n, true);
    else if (matchesKey(data, "ctrl+u")) this.scroll(-Math.floor(h / 2) * n, true);
    else if (matchesKey(data, "ctrl+f") || matchesKey(data, "pageDown") || ch === " ") this.scroll((h - 2) * n, true);
    else if (matchesKey(data, "ctrl+b") || matchesKey(data, "pageUp")) this.scroll(-(h - 2) * n, true);
    else if (matchesKey(data, "ctrl+e")) this.scroll(n, false);
    else if (matchesKey(data, "ctrl+y")) this.scroll(-n, false);
    else if (ch === "/" || ch === "?") this.startSearch(ch === "/");
    else if (ch === "n" || ch === "N") {
      if (this.search) this.goMatch(ch === "n" ? this.search.forward : !this.search.forward, n);
      else this.message = "No previous search";
    } else if (ch === "*" || ch === "#") {
      const word = wordAt(line.text, offsetInLine(line, this.cursor));
      if (!word) { this.message = "No word under cursor"; return; }
      const pattern = compile(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b\\C`)!;
      remember(`\\b${word}\\b`);
      this.setSearch(pattern, ch === "*", word);
      this.goMatch(ch === "*", n);
    } else if (ch === "f") this.startHints();
    else if (ch === "g" || ch === "[" || ch === "]") { this.pending = ch; this.count = hadCount ? String(n) : ""; }
    else if (ch === "v" || ch === "V") {
      const target: Mode = ch === "v" ? "visual" : "vline";
      if (this.mode === target) this.mode = "normal";
      else { if (!visual) this.anchor = { ...this.cursor }; this.mode = target; }
    } else if (ch === "o" && visual) {
      const a = this.anchor; this.anchor = { ...this.cursor }; this.moveTo(a);
    } else if (ch === "y" && visual) { const text = this.selection(); this.mode = "normal"; this.yank(text); }
    else if (ch === "y") { this.pending = "y"; this.count = hadCount ? String(n) : ""; }
    else if (ch === "Y") this.yank(visual ? this.selection() : this.wholeLines(n));
    else if (ch === "I" || ch === ">") {
      const text = visual ? this.selection() : this.wholeLines();
      if (!text) { this.message = "Nothing selected"; return; }
      this.actions.insert(ch === ">" ? quote(text) : text);
      this.actions.done();
    }
  }

  private preset(name: PresetName): void {
    const p = PRESETS[name];
    this.setSearch(p.pattern, true, p.label, p.filter);
    if (this.goMatch(true)) this.message = `${p.label}: n/N to move, v to select, f for hints`;
  }

  // --- rendering ----------------------------------------------------------------------------

  render(width: number): string[] {
    const th = this.theme;
    const h = this.height();
    const out: string[] = [];
    const title = ` COPY MODE${this.snap.fallback ? " (session text)" : ""} `;
    const keys = "/ ? n N search · v V y yank · f hints · gu gf gh ge · [[ ]] [t ]t [e ]e · ⏎ jump · q quit";
    out.push(truncateToWidth(`${th.bold(th.fg("accent", title))} ${th.fg("dim", keys)}`, width));
    const visual = this.mode === "visual" || this.mode === "vline";
    const sel = visual ? this.selected() : undefined;
    for (let i = 0; i < h; i++) {
      const row = this.top + i;
      if (row >= this.plain.length) { out.push(th.fg("dim", "~")); continue; }
      out.push(this.renderRow(row, width, sel));
    }
    out.push(this.statusLine(width));
    return out;
  }

  private renderRow(row: number, width: number, sel: [Pos, Pos] | undefined): string {
    const text = this.plain[row]!;
    type Span = { start: number; end: number; style: (s: string) => string; label?: string };
    const spans: Span[] = [];
    if (this.search && this.mode !== "hint") {
      for (const m of this.search.rows.get(row) ?? []) spans.push({ start: m.start, end: m.end, style: m.index === this.search.current ? SGR.current : SGR.match });
    }
    if (sel && row >= sel[0].row && row <= sel[1].row) {
      const linewise = this.mode === "vline";
      const start = linewise || row > sel[0].row ? 0 : sel[0].col;
      const end = linewise || row < sel[1].row ? Math.max(text.length, 1) : graphemeRange(text, sel[1].col)[1];
      spans.push({ start, end, style: SGR.select });
    }
    if (this.mode === "hint") {
      for (const hint of this.hints) for (const s of hint.segments) {
        if (s.row === row) spans.push({ start: s.start, end: s.end, style: (t) => this.theme.fg("dim", t), label: s === hint.at ? hint.label : undefined });
      }
    }
    const isCursorRow = row === this.cursor.row && this.mode !== "hint";
    if (!spans.length && !isCursorRow) return truncateToWidth(this.snap.lines[row] ?? text, width);
    // Restyle the plain text: highlights win over the original colors on this row.
    const padded = isCursorRow && this.cursor.col >= text.length ? text.padEnd(this.cursor.col + 1) : text;
    let out = "";
    for (let col = 0; col < padded.length;) {
      const span = spans.filter((s) => col >= s.start && col < s.end).pop();
      const next = graphemeRange(padded, col)[1];
      if (isCursorRow && col === this.cursor.col) { out += SGR.cursor(padded.slice(col, next)); col = next; continue; }
      if (span?.label && col === span.start) {
        // The label takes the place of the characters under it, padded when one of them is wider.
        let end = next;
        while (end < span.end && visibleWidth(padded.slice(col, end)) < span.label.length) end = graphemeRange(padded, end)[1];
        out += SGR.hint(span.label.padEnd(visibleWidth(padded.slice(col, end))));
        col = end;
        continue;
      }
      let end = next;
      while (end < padded.length && !(isCursorRow && end === this.cursor.col) && spans.filter((s) => end >= s.start && end < s.end).pop() === span && !(span?.label && end === span.start)) end = graphemeRange(padded, end)[1];
      const chunk = padded.slice(col, end);
      out += span ? span.style(chunk) : chunk;
      col = end;
    }
    return truncateToWidth(out, width);
  }

  private statusLine(width: number): string {
    const th = this.theme;
    let left: string;
    if (this.mode === "search") left = `${this.input.forward ? "/" : "?"}${this.input.text}\x1b[7m \x1b[27m`;
    else if (this.mode === "hint") left = th.fg("warning", `pick: label copies, Shift+label inserts${this.hintTyped ? ` · ${this.hintTyped}` : ""}`);
    else if (this.message) left = /failed|not found|No /.test(this.message) ? th.fg("error", this.message) : th.fg("warning", this.message);
    else if (this.mode === "visual" || this.mode === "vline") left = th.bold(this.mode === "visual" ? "-- VISUAL --" : "-- VISUAL LINE --") + th.fg("dim", "  y copy · I insert · > quote · o other end");
    else left = this.pending || this.count ? `${this.count}${this.pending}` : "";
    const s = this.search;
    const counter = s && s.matches.length ? `[${s.current === undefined ? "?" : s.current + 1}/${s.matches.length}] ` : "";
    const pct = this.plain.length <= this.height() ? "All" : this.top === 0 ? "Top" : this.top + this.height() >= this.plain.length ? "Bot" : `${Math.round((this.top / (this.plain.length - this.height())) * 100)}%`;
    const right = th.fg("dim", `${counter}${this.cursor.row + 1},${this.cursor.col + 1}  ${pct}`);
    const gap = width - visibleWidth(left) - visibleWidth(right);
    return gap >= 1 ? `${left}${" ".repeat(gap)}${right}` : truncateToWidth(left, width);
  }

  invalidate(): void {}
}

/** The printable character a key produced, if any. */
function printable(data: string): string | undefined {
  const kitty = decodeKittyPrintable(data);
  if (kitty !== undefined) return kitty;
  if (data.length === 1 && data >= " " && data !== "\x7f") return data;
  if ([...data].length === 1 && data.charCodeAt(0) > 127) return data;
  return undefined;
}
