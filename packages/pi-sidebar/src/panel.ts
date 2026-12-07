// The Sidebar panel: a title bar with what main is doing, Sidebar's conversation in Pi's own look,
// Pi's working row while Sidebar answers, a one-line notice or confirmation, the composer, and a hint
// row. It lives in Pi's fullscreen layout next to main (see layout.ts). Keys follow Pi's own
// keybindings (`getKeybindings()`), so whatever you bound for main works here too.
import { getSelectListTheme, keyText, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  getKeybindings,
  isKeyRelease,
  Loader,
  matchesKey,
  ScrollView,
  SelectList,
  truncateToWidth,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
  type Focusable,
  type SelectItem,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { EDITOR_MODE, EDITOR_SURFACE, INPUT_CONTEXT, requestEditorFactory, requestWorkingStats, type EditorModeContext, type PinnedPrompt, type PromptPinService, type StashController, type SuiteEditor, type WorkingCounter } from "./contract.ts";
import { contentText, PiChat, type ToolRenderers } from "./pi-chat.ts";
import { isNoteMarker } from "./headsup/thread.ts";
import { displayMessage } from "./quiz/protocol.ts";

export interface StatusPart {
  text: string;
  /** Dropped when the line does not fit; higher numbers go first. */
  optional?: number;
}

/** One line that fits `width`: optional parts drop out first, then the line is cut. */
export function fitStatus(parts: StatusPart[], width: number, separator: string): string {
  let kept = parts;
  const line = () => kept.map((p) => p.text).join(separator);
  const droppable = parts.filter((p) => p.optional).sort((a, b) => b.optional! - a.optional!);
  for (const part of droppable) {
    if (visibleWidth(line()) <= width) break;
    kept = kept.filter((p) => p !== part);
  }
  return truncateToWidth(line(), Math.max(1, width));
}

export interface PanelHost {
  /** Renderer definitions from Sidebar's own live session, if present. */
  toolDefinition?(name: string): ToolRenderers | undefined;
  /** Title-bar parts: what main is doing, cache figures. */
  status(theme: Theme): StatusPart[];
  /** A question (or a `/` command) from the composer. */
  submit(text: string): void;
  /** Confirmed send of a held question. */
  confirm(text: string): void;
  abort(): void;
  focusMain(): void;
  focusSidebar(): void;
  close(): void;
  isBusy(): boolean;
  /** Ctrl+' by default: open or close Sidebar. */
  matchesToggle(data: string): boolean;
  /** How the open/close key is written in hints, e.g. ctrl+'. */
  toggleLabel: string;
  /** Optional direct focus-switch keys (`PI_SIDEBAR_FOCUS_KEYS`). */
  matchesFocusSwitch(data: string): boolean;
  /** Whether main hides thinking blocks (its `hideThinkingBlock` setting). */
  mainHidesThinking(): boolean;
  /** Main's editor padding (its `editorPaddingX` setting), so the prompt starts where main's does. */
  editorPaddingX?(): number;
  cwd: string;
  events?: { emit(channel: string, data: unknown): void };
  /** pi-sticky-last-prompt's pinned prompt bar, when it is active. */
  pinService?(): PromptPinService | undefined;
  /** Sidebar's own prompt stash from pi-stash, when it is active; kept by the host across panel rebuilds. */
  stash?(): StashController | undefined;
  /** Main's model-cycling keys (Ctrl+P, Shift+Ctrl+P): Sidebar's next or previous model. */
  cycleModel?(direction: 1 | -1): void;
  /** Main's model-picker key (Ctrl+L): pick Sidebar's model. */
  pickModel?(): void;
}

/** A choice shown in Sidebar itself, in the composer's place (Sidebar's model picker). */
export interface PickerOptions {
  title: string;
  items: SelectItem[];
  /** The item the cursor starts on. */
  selected?: number;
  onSelect(value: string): void;
  onCancel?(): void;
}

type Notice = { kind: "info" | "warning" | "error"; text: string } | { kind: "confirm"; title: string; message: string; text: string };

/** A row drawn from state on every render; clicking it focuses Sidebar. */
interface Hint {
  key: string;
  action: string;
}

/** Lay hints out as columns: actions on the first row, their keys under them on the second. */
export function hintColumns(hints: Hint[], width: number, lead: string | undefined, action: (s: string) => string, key: (s: string) => string): string[] {
  const sep = "  ";
  const budget = Math.max(0, width - 1);
  const colWidth = (h: Hint) => Math.max(visibleWidth(h.action), visibleWidth(h.key));
  const leadWidth = lead ? visibleWidth(lead) + sep.length : 0;
  const total = (cols: Hint[]) => leadWidth + cols.reduce((n, h, i) => n + colWidth(h) + (i ? sep.length : 0), 0);
  let cols = hints;
  // Drop from the end, but keep the last hint (close) as long as anything else fits beside it.
  while (cols.length > 1 && total(cols) > budget) cols = cols.length > 2 ? [...cols.slice(0, -2), cols[cols.length - 1]!] : cols.slice(0, 1);
  const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - visibleWidth(s)));
  const top = cols.map((h) => action(pad(h.action, colWidth(h)))).join(sep);
  const bottom = cols.map((h) => key(pad(h.key, colWidth(h)))).join(sep);
  const prefix = lead ? `${lead}${sep}` : "";
  const blank = " ".repeat(leadWidth);
  return [truncateToWidth(` ${prefix}${top}`, width), truncateToWidth(` ${blank}${bottom}`, width)];
}

class Row implements Component {
  constructor(private readonly draw: (width: number) => string[], private readonly onClick: () => void) {}
  render(width: number): string[] {
    return this.draw(width);
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click") return undefined;
    this.onClick();
    return { handled: true };
  }
  invalidate(): void {}
}

/** Pi's working row (its spinner, colors and pi-status-footer's message, as main has) while Sidebar answers. */
class WorkingRow implements Component {
  private readonly loader: Loader;
  /** This run's counter from pi-status-footer, when it shows main's working stats. */
  private stats: WorkingCounter | undefined;
  private startedAt = 0;
  private running = false;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private retry: string | undefined;

  constructor(private readonly tui: TUI, theme: () => Theme, private readonly events: PanelHost["events"]) {
    this.loader = new Loader(tui, (text) => theme().fg("accent", text), (text) => theme().fg("muted", text), "Working");
    this.loader.stop();
  }

  get active(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.retry = undefined;
    this.startedAt = Date.now();
    const service = requestWorkingStats(this.events);
    this.stats = service?.create();
    this.refresh();
    this.loader.start();
    this.ticker = setInterval(() => this.refresh(), service?.refreshMs ?? 1000);
    this.ticker.unref?.();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.loader.stop();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = undefined;
    this.tui.requestRender();
  }

  apply(event: Record<string, unknown>): void {
    if (event.type === "agent_start") this.start();
    else if (event.type === "agent_end") this.stop();
    else if (event.type === "message_update" && event.assistantMessageEvent) {
      this.stats?.apply(event.assistantMessageEvent);
      this.retry = undefined;
      this.refresh();
    } else if (event.type === "auto_retry_start") {
      this.retry = "Retrying…";
      this.refresh();
    }
  }

  private refresh(): void {
    if (!this.running) return;
    this.loader.setMessage(this.retry ?? this.stats?.message(Date.now() - this.startedAt) ?? "Working");
  }

  render(width: number): string[] {
    return this.running ? this.loader.render(width) : [];
  }

  invalidate(): void {
    this.loader.invalidate();
  }

  dispose(): void {
    this.stop();
  }
}

/** Pi's editor, or pi-vim's embedded editor when it answers the suite contract. */
function overlayShown(tui: TUI): boolean {
  try {
    return (tui as { hasOverlay?(): boolean }).hasOverlay?.() === true;
  } catch {
    return false;
  }
}

class Composer implements Component, Focusable {
  private readonly editor: (Component & Focusable & { getText(): string; setText(text: string): void; handleInput(data: string): void }) | SuiteEditor;
  private readonly suite: boolean;
  private _focused = false;

  /** Whether the composer is pi-vim's editor (Ctrl+U/D scroll in Insert and idle Normal mode). */
  get vim(): boolean {
    return this.suite;
  }

  constructor(private readonly tui: TUI, theme: () => Theme, private readonly panel: SidebarPanel, private readonly host: PanelHost) {
    const editorTheme: EditorTheme = {
      borderColor: (text) => theme().fg(panel.focused ? "borderAccent" : "borderMuted", text),
      selectList: getSelectListTheme(),
    };
    const paddingX = Math.max(0, Math.min(3, Math.floor(host.editorPaddingX?.() ?? 0)));
    const provided = requestEditorFactory(host.events);
    let suiteEditor: SuiteEditor | undefined;
    if (provided?.factory) {
      try {
        suiteEditor = provided.factory({
          surface: "embedded",
          tui,
          theme: editorTheme,
          keybindings: getKeybindings() as never,
          onSubmit: (text) => this.submit(text),
          onCancel: () => {},
          scrollViewport: (direction) => panel.scroll(direction * 0.5),
          notify: (message, type) => panel.notice({ kind: type, text: message }),
          paddingX,
          initialText: "",
          initialMode: "insert",
        });
      } catch {
        suiteEditor = undefined;
      }
    }
    if (suiteEditor) {
      this.editor = suiteEditor;
      this.suite = true;
    } else {
      const editor = new Editor(tui, editorTheme, { paddingX });
      editor.onSubmit = (text) => this.submit(text);
      this.editor = editor;
      this.suite = false;
    }
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.editor.focused = value;
    // An overlay that takes focus from Sidebar (Pi's transcript search, a selector) acts for Sidebar,
    // so Sidebar stays the active half (and Pi's primary scroll view) until focus moves elsewhere.
    if (value || !overlayShown(this.tui)) this.panel.focused = value;
  }

  [INPUT_CONTEXT](): "editor" {
    return "editor";
  }

  [EDITOR_MODE](): EditorModeContext {
    return this.suite
      ? (this.editor as SuiteEditor)[EDITOR_MODE]()
      : { state: "insert", mode: "insert", pending: "", ex: null, autocomplete: false };
  }

  readonly [EDITOR_SURFACE] = "embedded" as const;

  getText(): string {
    return this.editor.getText();
  }

  setText(text: string): void {
    this.editor.setText(text);
  }

  private submit(text: string): void {
    const value = text.trim();
    if (!value) return;
    (this.editor as { addToHistory?(text: string): void }).addToHistory?.(value);
    this.editor.setText("");
    this.panel.submit(value);
    this.host.stash?.()?.submitted(value);
  }

  /** The editor pi-stash stashes from. */
  get editorComponent(): { getText(): string; setText(text: string): void } {
    return this.editor;
  }

  handleInput(data: string): void {
    const keys = getKeybindings();
    if (this.host.matchesToggle(data)) return this.host.close();
    if (this.host.matchesFocusSwitch(data)) return this.host.focusMain();
    if (this.panel.picker) {
      this.panel.picker.list.handleInput(data);
      this.tui.requestRender();
      return;
    }
    const pending = this.panel.pendingConfirm();
    if (pending) {
      if (matchesKey(data, "enter")) {
        this.panel.clearNotice();
        this.host.confirm(pending.text);
        return;
      }
      if (keys.matches(data, "app.interrupt")) {
        this.panel.clearNotice();
        if (!this.getText().trim()) this.setText(pending.text);
        return;
      }
    }
    // Main's own action keys, as you bound them, act on Sidebar.
    // Ctrl+C (app.clear) stops a running answer too, as in Claude Code; idle, it clears the composer.
    if ((keys.matches(data, "app.interrupt") || keys.matches(data, "app.clear")) && this.host.isBusy()) return this.host.abort();
    if (this.host.stash?.()?.handleKey(data)) return;
    if (keys.matches(data, "app.tools.expand")) return this.panel.toggleExpanded();
    if (keys.matches(data, "app.thinking.toggle")) return this.panel.toggleThinking();
    if (this.host.cycleModel && keys.matches(data, "app.model.cycleForward")) return this.host.cycleModel(1);
    if (this.host.cycleModel && keys.matches(data, "app.model.cycleBackward")) return this.host.cycleModel(-1);
    if (this.host.pickModel && keys.matches(data, "app.model.select")) return this.host.pickModel();
    // As in main's pi-vim prompt, Ctrl+U/D scroll in Insert mode too; the embedded editor only scrolls
    // from idle Normal mode and leaves EX, Visual and pending input to the editor.
    if (this.suite && this[EDITOR_MODE]().state === "insert") {
      const direction = matchesKey(data, "ctrl+u") ? -1 : matchesKey(data, "ctrl+d") ? 1 : 0;
      if (direction !== 0) return isKeyRelease(data) ? undefined : this.panel.scroll(direction * 0.5);
    }
    if (!this.suite) {
      if (keys.matches(data, "app.interrupt") && this.panel.hasNotice()) return this.panel.clearNotice();
      if (keys.matches(data, "app.clear")) return this.editor.setText("");
      // Ctrl+D quits Pi from main's empty editor; Sidebar never quits Pi.
      if (keys.matches(data, "app.exit") && !this.getText()) return;
    }
    this.editor.handleInput(data);
  }

  render(width: number): string[] {
    return this.panel.picker ? this.panel.pickerLines(width) : this.editor.render(width);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click") return undefined;
    this.host.focusSidebar();
    return { handled: true };
  }

  invalidate(): void {
    this.editor.invalidate();
  }

  dispose(): void {
    if (this.suite) {
      try { (this.editor as SuiteEditor).dispose(); } catch { /* already gone */ }
    }
  }
}

export class SidebarPanel {
  readonly root: VStack;
  readonly input: Composer;
  readonly chat: PiChat;
  readonly view: ScrollView;
  readonly working: WorkingRow;
  private note: Notice | undefined;
  /** Main's thinking setting last applied to the chat; Sidebar's own toggle lasts until it changes. */
  private mainThinking: boolean | undefined;
  focused = false;
  unread = false;
  /** A choice showing in the composer's place, while one is open. */
  picker: { title: string; list: SelectList } | undefined;
  /** The prompt pinned on the top row in the last frame, and that row in document lines. */
  private pinned: { anchor: PinnedPrompt; row: number } | undefined;
  private recheck = false;

  constructor(private readonly tui: TUI, private readonly theme: () => Theme, private readonly host: PanelHost) {
    this.chat = new PiChat(() => theme(), { cwd: host.cwd, toolDefinition: (name) => host.toolDefinition?.(name), userMessagesFromEvents: true, requestRender: () => tui.requestRender(), displayAssistant: displayMessage });
    this.syncThinking();
    const body: Component = {
      render: (width) => {
        this.syncThinking();
        if (this.chat.empty) {
          this.pinned = undefined;
          return this.emptyState(width);
        }
        return this.pin(this.chat.render(width), width);
      },
      handleMouse: (event) => {
        const pinned = this.pinned;
        if (pinned && event.y === pinned.row && event.button === "left") {
          if (event.type === "press") return { handled: true, render: false };
          if (event.type === "click") {
            this.view.scrollTo(Math.max(0, pinned.anchor.start - 1), { disableFollow: true });
            this.tui.requestRender();
            return { handled: true };
          }
        }
        return this.chat.handleMouse(event);
      },
      invalidate: () => {},
    };
    this.view = new ScrollView(body, { follow: "end", primary: false, overscroll: "contain", scrollbar: "auto" });
    this.working = new WorkingRow(tui, theme, host.events);
    this.input = new Composer(tui, theme, this, host);
    const focus = () => host.focusSidebar();
    const title = new Row((width) => [this.titleLine(width)], focus);
    const notice = new Row((width) => this.noticeLines(width), focus);
    const hint = new Row((width) => this.hintLines(width), focus);
    // Main's editor dock always has one blank row above the editor (Pi's empty widgets-above
    // container is a Spacer(1)), below the working row; notices sit after it, as widgets do.
    const spacer = new Row(() => [""], focus);
    this.root = new VStack([
      { component: title, basis: "auto" },
      { component: this.view, basis: 0, grow: 1, minSize: 1 },
      { component: this.working, basis: "auto" },
      { component: spacer, basis: "auto" },
      { component: notice, basis: "auto" },
      { component: this.input, basis: "auto" },
      { component: hint, basis: "auto" },
    ]);
  }

  submit(text: string): void {
    this.host.submit(text);
  }

  /** Show a choice in the composer's place; Enter picks, Esc cancels, and the composer comes back. */
  openPicker(options: PickerOptions): void {
    // Pi's select-list colors, from the theme Sidebar draws with.
    const t = () => this.theme();
    const list = new SelectList(options.items, Math.min(10, Math.max(1, options.items.length)), {
      selectedPrefix: (text) => t().fg("accent", text),
      selectedText: (text) => t().fg("accent", text),
      description: (text) => t().fg("muted", text),
      scrollInfo: (text) => t().fg("muted", text),
      noMatch: (text) => t().fg("muted", text),
    });
    if (options.selected !== undefined) list.setSelectedIndex(options.selected);
    const close = () => {
      if (this.picker?.list !== list) return false;
      this.picker = undefined;
      this.tui.requestRender();
      return true;
    };
    list.onSelect = (item) => { if (close()) options.onSelect(item.value); };
    list.onCancel = () => { if (close()) options.onCancel?.(); };
    this.picker = { title: options.title, list };
    this.tui.requestRender();
  }

  closePicker(): void {
    this.picker = undefined;
    this.tui.requestRender();
  }

  pickerLines(width: number): string[] {
    const picker = this.picker;
    if (!picker) return [];
    const t = this.theme();
    const rule = t.fg("borderAccent", "─".repeat(Math.max(1, width)));
    return [rule, truncateToWidth(` ${t.fg("accent", t.bold(picker.title))}`, width), ...picker.list.render(width), rule];
  }

  /**
   * Main's pinned prompt bar (pi-sticky-last-prompt's), on Sidebar's transcript. Pi lays the transcript out before it scrolls
   * it, so the top row is predicted from the scroll view's state as it will be after this frame; a
   * wrong guess (the viewport just changed height) is redrawn on the next frame.
   */
  private pin(lines: string[], width: number): string[] {
    const view = this.view;
    const height = view.viewportHeight;
    const end = Math.max(0, lines.length - height);
    const top = view.isFollowingEnd ? end : Math.min(view.scrollTop, end);
    const service = this.host.pinService?.();
    const anchor = service && height > 1 ? service.anchor(this.chat.children, width, top) : undefined;
    this.pinned = anchor ? { anchor, row: top } : undefined;
    if (!this.recheck) {
      this.recheck = true;
      queueMicrotask(() => {
        this.recheck = false;
        if (view.scrollTop !== top || view.viewportHeight !== height) this.tui.requestRender();
      });
    }
    if (!anchor) return lines;
    const pinned = lines.slice();
    pinned[top] = service!.bar(this.theme(), anchor.text, width);
    return pinned;
  }

  /** A Sidebar session event: the chat and the working row follow it. */
  apply(event: Record<string, unknown>): void {
    // A hidden-marker user message (a blog draft's long instructions) is never shown, as when seeded.
    const message = event.message as { role?: string; content?: unknown } | undefined;
    const hidden = event.type === "message_start" && message?.role === "user" && isNoteMarker(contentText(message.content));
    if (!hidden) this.chat.apply(event);
    this.working.apply(event);
  }

  notice(note: Notice): void {
    this.note = note;
    this.tui.requestRender();
  }

  clearNotice(): void {
    this.note = undefined;
    this.tui.requestRender();
  }

  hasNotice(): boolean {
    return !!this.note;
  }

  pendingConfirm(): Extract<Notice, { kind: "confirm" }> | undefined {
    return this.note?.kind === "confirm" ? this.note : undefined;
  }

  /** Scroll Sidebar's conversation: lines, or pages when |amount| <= 1. */
  scroll(amount: number): void {
    const lines = Math.abs(amount) <= 1 ? Math.round(amount * Math.max(1, this.view.viewportHeight - 2)) : amount;
    this.view.scrollBy(lines);
    this.tui.requestRender();
  }

  scrollLines(lines: number): void {
    this.view.scrollBy(lines);
    this.tui.requestRender();
  }

  scrollToStart(): void {
    this.view.scrollToStart();
    this.tui.requestRender();
  }

  scrollToEnd(): void {
    this.view.scrollToEnd();
    this.tui.requestRender();
  }

  toggleExpanded(): void {
    this.chat.setExpanded(!this.chat.isExpanded);
  }

  /** Flip how Sidebar shows reasoning, until main's own setting changes. */
  toggleThinking(): void {
    this.chat.setThinkingHidden(!this.chat.thinkingHidden);
  }

  /** Follow main's `hideThinkingBlock` whenever it changes. */
  private syncThinking(): void {
    const hidden = this.host.mainHidesThinking();
    if (hidden === this.mainThinking) return;
    this.mainThinking = hidden;
    if (this.chat.thinkingHidden !== hidden) this.chat.setThinkingHidden(hidden);
  }

  dispose(): void {
    this.working.dispose();
    this.input.dispose();
  }

  private emptyState(width: number): string[] {
    const t = this.theme();
    const lines = [
      "",
      t.fg("muted", "Ask about what main is doing, why, or how the code works."),
      t.fg("dim", "Sidebar reads main's live conversation, never changes anything, and answers from main's prompt cache."),
      t.fg("dim", "/quiz quizzes you on main's changes and keeps track of what you know."),
      t.fg("dim", "/model (or your model picker key) runs Sidebar on another model for a second opinion."),
    ];
    return lines.flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(1, width - 1)).map((row) => ` ${row}`) : [""]));
  }

  private titleLine(width: number): string {
    const t = this.theme();
    const separator = t.fg("dim", " · ");
    if (this.focused) {
      const parts: StatusPart[] = [{ text: t.fg("accent", t.bold("◧ Sidebar")) }, ...this.host.status(t)];
      const line = fitStatus(parts, Math.max(1, width - 2), separator);
      return t.bg("selectedBg", ` ${line}${" ".repeat(Math.max(0, width - 2 - visibleWidth(line)))} `);
    }
    const parts: StatusPart[] = [{ text: "◧ Sidebar" }];
    if (this.unread) parts.push({ text: t.fg("accent", "● new answer") });
    parts.push({ text: `${this.host.toggleLabel} to close` }, ...this.host.status(t).map((p) => ({ ...p, optional: (p.optional ?? 0) + 1 })));
    return ` ${fitStatus(parts, Math.max(1, width - 1), separator)}`;
  }

  private noticeLines(width: number): string[] {
    const note = this.note;
    if (!note) return [];
    const t = this.theme();
    if (note.kind === "confirm") {
      return [
        truncateToWidth(t.fg("warning", ` ${note.title}`), width),
        truncateToWidth(t.fg("muted", ` ${note.message}`), width),
      ];
    }
    const color = note.kind === "error" ? "error" : note.kind === "warning" ? "warning" : "muted";
    return [truncateToWidth(t.fg(color, ` ${note.text}`), width)];
  }

  /**
   * Key hints as columns over two rows, the action above its key, so more fit across a narrow
   * pane than in one `key action` row. Unbound actions are left out; columns that do not fit are
   * dropped from the end, keeping the close key.
   */
  private hintLines(width: number): string[] {
    const t = this.theme();
    const raw = (key: string, action: string): Hint => ({ key: process.platform === "darwin" ? key.replace(/\balt\b/g, "option") : key, action });
    const bound = (id: Parameters<typeof keyText>[0], action: string): Hint => ({ key: keyText(id), action });
    const close = raw(this.host.toggleLabel, "close");
    let hints: Hint[];
    if (this.picker && this.focused) hints = [raw("↑↓", "navigate"), bound("tui.select.confirm", "select"), bound("tui.select.cancel", "cancel")];
    else if (this.note?.kind === "confirm") hints = [raw("enter", "send anyway"), bound("app.interrupt", "keep the question")];
    else if (!this.focused) hints = [close];
    else {
      // Your own scroll keys, as in main: pi-vim's Ctrl+U/D in Normal mode, and the transcript's end key.
      const scroll = [...(this.input.vim ? [raw("ctrl+u/d", "scroll")] : []), bound("tui.altScreen.bottom", "end")];
      hints = this.host.isBusy()
        ? [bound("app.interrupt", "stop"), ...scroll, close]
        : [raw("enter", "ask"), ...scroll, bound("app.tools.expand", "expand"), bound("app.thinking.toggle", "thinking"), raw("/new", "fresh thread"), close];
    }
    hints = hints.filter((h) => h.key);
    const stash = this.host.stash?.();
    const count = stash?.count ?? 0;
    const stashed = stash?.stashed ? t.fg("accent", count > 1 ? `stashed ${count}` : "stashed") : undefined;
    return hintColumns(hints, width, stashed, (s) => t.fg("muted", s), (s) => t.fg("dim", s));
  }
}
