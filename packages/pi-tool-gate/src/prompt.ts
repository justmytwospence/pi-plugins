// herdr-web-ui and Collie read this dialog off the screen for phone cards; keep its layout compatible.
// See "herdr-web-ui compatibility" and "Collie compatibility" in the repository's docs/clients.md, and run
// `npm run check:clients`, before changing rendering.
// The approval dialog. In Pi's terminal UI a held call is shown laid out and highlighted (bash one
// step per line, edits as diffs), with why it was held and the agent's case rendered as Markdown;
// long parts are clamped and ctrl+o expands them. `n` (or the "Block with a message" row) opens a
// field under the choices whose text goes to the agent with the refusal. The choices and the field
// end as Pi's own select and input dialogs do, which herdr-web-ui reads as a chat card. Elsewhere (RPC clients, forwarded subagent
// dialogs) it falls back to a plain select with a one-line summary, then a text input for a message.
import {
  DynamicBorder,
  type ExtensionContext,
  getMarkdownTheme,
  getSelectListTheme,
  highlightCode,
  type KeybindingsManager,
  keyHint,
  rawKeyHint,
  renderDiff,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  decodeKittyPrintable,
  Editor,
  type EditorTheme,
  isKeyRelease,
  Markdown,
  matchesKey,
  SelectList,
  Spacer,
  Text,
  type TUI,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { beginComposition, type EditorCreator, editorOwnsCancel, inline, type ProseEditor } from "./editor.ts";
import type { CallView } from "./view.ts";
import { raceRemote, type RemoteUi } from "./pifi-remote.ts";
import { askApprovalPortable } from "./portable.ts";

/** Pi 1.5's `blocked` option for inline `ctx.ui.custom()` (OSC 7501 program status). The 1.2.0 types here lack it, hence the cast; older Pi ignores it. */
const blockedOn = (kind: "question" | "permission" | "auth", message: string) => ({ blocked: { kind, message } }) as never;

const EDITOR_SURFACE = Symbol.for("pi-plugins.editor-surface.v1");
/** Characters of a shell command kept in the question when the preview shows all of it. */
const TARGET_CLIP = 60;

/** The extra row that refuses with a message; also `n` in the terminal dialog. */
export const BLOCK_WITH_MESSAGE = "Block with a message";

export interface Approval {
  view: CallView;
  /** Why the call was held, one line. */
  held?: string;
  /** The agent's case for the call, in its own words (Markdown). */
  agentCase?: string;
  /** Anything else the user should know, e.g. that Jev was unavailable. */
  note?: string;
  /** Choices, the last of which is the refusal Esc picks; "Block with a message" is added after them. */
  options: string[];
  /** What the allow choices add (rules, or folders), one entry each: shown under the question, so the choices stay short. */
  grant?: string[];
  /** The choice that opens the rule field, prefilled with `editText`; the answer carries the edited text. */
  editRow?: string;
  editText?: string;
  /** Opens the rule field at once with this complaint about `editText`, an edit that was not a rule. */
  editError?: string;
  /** A stable ID for each of `options`; with them a capable remote client gets typed dialogs. */
  actionIds?: Readonly<Record<string, string>>;
  /** The exact shell command, for remote clients (the terminal draws `view`). */
  command?: string;
  /** Where the call runs, for remote clients. */
  directory?: string;
}

/** The user's answer: a choice from the options, for a refusal with a message the message, for an edit the edited text. */
export interface ApprovalAnswer {
  choice: string;
  message?: string;
  edited?: string;
}

/** Ask the user to approve a call; resolves to the answer, or undefined if dismissed. */
export async function askApproval(
  ctx: ExtensionContext,
  approval: Approval,
  fallbackTitle: string,
  createEditor?: EditorCreator,
  mirror?: { ui: RemoteUi; title: string; signal: AbortSignal },
  signal?: AbortSignal,
): Promise<ApprovalAnswer | undefined> {
  const native = (signal?: AbortSignal) => {
    if (signal?.aborted) return Promise.resolve(undefined);
    return ctx.ui.custom<ApprovalAnswer | undefined>(
      (tui, theme, keybindings, done) => new ApprovalDialog(tui, theme, keybindings, approval, done, createEditor, signal),
      blockedOn("permission", fallbackTitle),
    );
  };
  const run = async (): Promise<ApprovalAnswer | undefined> => {
    if (ctx.mode === "tui" && mirror) {
      try {
        const result = await raceRemote<ApprovalAnswer>(native, (signal) =>
          mirror.ui.present && approval.actionIds
            ? askApprovalPortable(mirror.ui.present.bind(mirror.ui), approval, approval.actionIds, signal)
            : askApprovalWithDialogs(mirror.ui, approval, mirror.title, signal), mirror.signal);
        return mirror.signal.aborted ? undefined : result.value;
      } catch {
        return undefined;
      }
    }
    if (ctx.mode === "tui") {
      try {
        const answer = await native(signal);
        if (signal?.aborted || answer !== undefined) return answer;
      } catch {
        // Fall through to the plain dialog rather than lose the question.
      }
    }
    return askApprovalWithDialogs(ctx.ui, approval, fallbackTitle, signal);
  };
  if (!signal) return run();
  if (signal.aborted) return undefined;
  let onAbort: () => void = () => {};
  const cancelled = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([run(), cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function askApprovalWithDialogs(ui: Pick<RemoteUi, "select" | "input" | "editor">, approval: Approval, title: string, signal?: AbortSignal): Promise<ApprovalAnswer | undefined> {
  if (signal?.aborted) return undefined;
  const options = [...approval.options, BLOCK_WITH_MESSAGE];
  const choice = signal ? await ui.select(title, options, { signal }) : await ui.select(title, options);
  if (signal?.aborted || choice === undefined || !options.includes(choice)) return undefined;
  if (approval.editRow !== undefined && choice === approval.editRow) {
    const value = signal ? await ui.editor("Edit the rule", approval.editText ?? "", { signal }) : await ui.editor("Edit the rule", approval.editText ?? "");
    if (signal?.aborted) return undefined;
    const edited = value?.trim();
    return edited ? { choice, edited } : { choice };
  }
  if (choice !== BLOCK_WITH_MESSAGE) return { choice };
  const value = signal ? await ui.input("Message for the agent", "why, or what to do instead", { signal }) : await ui.input("Message for the agent", "why, or what to do instead");
  if (signal?.aborted) return undefined;
  const message = value?.trim();
  const refuse = approval.options[approval.options.length - 1] ?? "Block";
  return message ? { choice: refuse, message } : { choice: refuse };
}

/** Shows the first `limit()` lines of a child, then a hint to expand. */
class Clamp implements Component {
  private readonly child: Component;
  private readonly limit: () => number | undefined;
  private readonly hint: (hidden: number) => string;
  /** Whether the last render, or any before it, left lines out. */
  clamped = false;
  constructor(child: Component, limit: () => number | undefined, hint: (hidden: number) => string) {
    this.child = child;
    this.limit = limit;
    this.hint = hint;
  }
  render(width: number): string[] {
    const lines = this.child.render(width);
    const n = this.limit();
    if (n === undefined || lines.length <= n + 1) return lines;
    this.clamped = true;
    return [...lines.slice(0, n), this.hint(lines.length - n)];
  }
  invalidate(): void {
    this.child.invalidate();
  }
}

class ApprovalDialog implements Component {
  private expanded = false;
  private readonly root = new Container();
  /** The closing border. */
  private readonly footer = new Container();
  private readonly list: SelectList;
  private readonly title = new Text("", 1, 0);
  private readonly body = new Text("", 0, 0);
  private readonly held = new Text("", 1, 0);
  private readonly caseLabel = new Text("", 1, 0);
  private readonly caseText: Component;
  private readonly note = new Text("", 1, 0);
  private readonly clamps: Clamp[] = [];
  /** The message field, shown in place of the "Block with a message" row while open. */
  private readonly message: ProseEditor;
  private editing = false;
  /** What the open field is for: the message to the agent, or the edited rule. */
  private fieldKind: "message" | "rule" = "message";
  private readonly drafts = { message: "", rule: "" };
  private emptyMessage = false;
  private hasFocus = false;
  private finished = false;
  private readonly onAbort = () => this.finish(undefined);
  private readonly signal?: AbortSignal;

  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly a: Approval;
  private readonly refuse: string;
  private readonly done: (answer: ApprovalAnswer | undefined) => void;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    a: Approval,
    done: (answer: ApprovalAnswer | undefined) => void,
    createEditor?: EditorCreator,
    signal?: AbortSignal,
  ) {
    this.signal = signal;
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.a = a;
    this.done = done;
    this.refuse = a.options[a.options.length - 1] ?? "Block";
    const rows = [...a.options, BLOCK_WITH_MESSAGE];
    this.list = new SelectList(
      rows.map((o) => ({ value: o, label: o })),
      rows.length,
      getSelectListTheme(),
    );
    this.drafts.rule = a.editText ?? "";
    this.list.onSelect = (item) => {
      if (item.value === BLOCK_WITH_MESSAGE) this.openField("message");
      else if (a.editRow !== undefined && item.value === a.editRow) this.openField("rule");
      else this.finish({ choice: item.value });
    };
    this.list.onCancel = () => this.finish({ choice: this.refuse });
    const editorTheme: EditorTheme = { borderColor: (s) => theme.fg("warning", s), selectList: getSelectListTheme() };
    const submit = (text: string) => this.submitField(text);
    this.message = createEditor?.(tui, editorTheme, keybindings, submit, () => this.closeField()) ?? (new Editor(tui, editorTheme) as ProseEditor);
    this.message.onSubmit = submit;

    const bodyRows = () => (this.expanded ? undefined : Math.max(8, Math.floor(tui.terminal.rows * 0.4)));
    const more = (hidden: number) =>
      `${theme.fg("muted", `... ${hidden} more line${hidden === 1 ? "" : "s"}, `)}${keyHint("app.tools.expand", "to expand")}`;
    this.caseText = a.agentCase ? new Markdown(a.agentCase, 1, 0, getMarkdownTheme()) : new Text("", 1, 0);

    const border = () => new DynamicBorder((s) => theme.fg("warning", s));
    const clamp = (child: Component, limit: () => number | undefined) => {
      const c = new Clamp(child, limit, more);
      this.clamps.push(c);
      return c;
    };
    const box = new Box(1, 1, (s) => theme.bg("toolPendingBg", s));
    box.addChild(clamp(this.body, bodyRows));
    this.root.addChild(border());
    this.root.addChild(new Spacer(1));
    this.root.addChild(this.title);
    this.root.addChild(new Spacer(1));
    this.root.addChild(box);
    if (a.held) {
      this.root.addChild(new Spacer(1));
      this.root.addChild(this.held);
    }
    if (a.held !== undefined || a.agentCase !== undefined) {
      this.root.addChild(new Spacer(1));
      this.root.addChild(this.caseLabel);
      if (a.agentCase) this.root.addChild(clamp(this.caseText, () => (this.expanded ? undefined : 12)));
    }
    if (a.note) {
      this.root.addChild(new Spacer(1));
      this.root.addChild(this.note);
    }
    this.root.addChild(new Spacer(1));
    const options = new Box(1, 0);
    const selectTheme = getSelectListTheme();
    // Laid out as Pi's own select and input dialogs are (question, blank, rows, blank, key hint),
    // which is what herdr-web-ui reads a pi dialog off the screen by: a phone then gets the
    // options, or a text box for the message, instead of a bare Enter/Esc card.
    options.addChild({
      render: (width: number) => {
        const question = [...this.question().flatMap((line) => wrapTextWithAnsi(theme.fg("text", line), Math.max(1, width))), ...this.grantLines(width)];
        const out = [...question, "", ...this.list.render(width), ""];
        const wrapHint = (text: string) => new Text(text, 0, 0).render(Math.max(1, width));
        if (!this.editing) {
          return [...out, ...wrapHint(`${rawKeyHint("n", "message")}  ${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", "cancel")}`)];
        }
        // The field opens under the rows, as Pi's own text input: a title, then `›`.
        const rule = this.fieldKind === "rule";
        const plural = (this.a.grant?.length ?? 0) > 1;
        const title = this.emptyMessage
          ? wrapHint(theme.fg("warning", rule ? "Type a rule, or Esc to go back." : "Type a message for the agent, or Esc to go back."))
          : this.a.editError && rule
            ? [theme.fg("accent", theme.bold(plural ? "Edit the rules" : "Edit the rule")), ...wrapHint(theme.fg("warning", this.a.editError))]
            : [theme.fg("accent", theme.bold(rule ? (plural ? "Edit the rules (one per line)" : "Edit the rule") : "Message for the agent"))];
        const field = inline(selectTheme.selectedPrefix("› "), "", this.message, width, theme);
        return [...out, ...title, "", ...field, "", ...wrapHint(`${keyHint("tui.select.confirm", "submit")}  ${keyHint("tui.select.cancel", "cancel")}`)];
      },
      invalidate: () => this.list.invalidate(),
    });
    this.root.addChild(options);
    this.footer.addChild(border());
    this.paint();
    if (a.editError !== undefined && a.editRow !== undefined) this.openField("rule");
    signal?.addEventListener("abort", this.onAbort, { once: true });
    if (signal?.aborted) this.onAbort();
  }

  /** Bake the theme's colours into the text; again on every theme change. */
  private paint(): void {
    const { theme, a } = this;
    const v = a.view;
    this.title.setText(
      [
        theme.fg("warning", theme.bold("Allow?")),
        theme.fg("toolTitle", theme.bold(v.tool)),
        v.subject ? theme.fg("accent", v.subject) : "",
        v.note ? theme.fg("muted", `(${v.note})`) : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    const body =
      v.body.kind === "diff"
        ? renderDiff(v.body.text)
        : v.body.text
          ? highlightCode(v.body.text, v.body.lang).join("\n")
          : theme.fg("muted", "(empty)");
    this.body.setText(body);
    this.held.setText(`${theme.fg("warning", theme.bold("Held: "))}${theme.fg("text", a.held ?? "")}`);
    this.caseLabel.setText(
      theme.fg("accent", theme.bold("Agent:")) + (a.agentCase ? "" : ` ${theme.fg("muted", theme.italic("(gave no reason)"))}`),
    );
    this.note.setText(theme.fg("muted", a.note ?? ""));
  }

  /** The rules or folders the allow choices add, wrapped, under the question; long ones are cut. */
  private grantLines(width: number): string[] {
    const lines = (this.a.grant ?? []).flatMap((line) => wrapTextWithAnsi(this.theme.fg("text", line), Math.max(1, width)));
    return lines.length > 8 ? [...lines.slice(0, 7), this.theme.fg("muted", "...")] : lines;
  }

  /**
   * Keep Action/Target in one paragraph: phone readers scan only eight question rows and never
   * see the preview. A shell command the preview already shows in full is cut to a short label,
   * and an action that only repeats the title's tool name is left out.
   */
  private question(): string[] {
    const v = this.a.view;
    const shell = (v.tool === "bash" || v.tool === "bg_run") && v.body.kind === "code";
    const command = shell ? v.body.text.split("\n")[0]?.trim() : "";
    const flat = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").replace(/\s+/gu, " ").trim();
    const action = flat(v.action || v.tool) || "Tool";
    let target = flat(v.target || v.subject || command || "Not specified");
    if (shell && v.body.text.trim() && target.length > TARGET_CLIP) {
      const cut = target.slice(0, TARGET_CLIP);
      const space = cut.lastIndexOf(" ");
      target = `${(space > TARGET_CLIP / 2 ? cut.slice(0, space) : cut).trimEnd()} …`;
    }
    return [action === flat(v.tool) ? `Target: ${target}` : `Action: ${action} · Target: ${target}`];
  }

  get focused(): boolean {
    return this.hasFocus;
  }

  set focused(value: boolean) {
    this.hasFocus = value;
    this.message.focused = value && this.editing;
  }

  readonly [EDITOR_SURFACE] = "embedded";

  /** Tells key-remapping extensions (pi-select-nav) that this dialog handles its own keys. */
  [Symbol.for("pi-plugins.input-context.v1")]() {
    return this.editing ? "editor" : "list";
  }

  handleInput(data: string): void {
    if (this.finished || isKeyRelease(data)) return;
    const kb = this.keybindings;
    if (this.editing) {
      this.emptyMessage = false;
      if (kb.matches(data, "tui.select.cancel") && !editorOwnsCancel(this.message)) this.closeField();
      else this.message.handleInput(data);
    } else if (kb.matches(data, "app.tools.expand")) {
      this.expanded = !this.expanded;
      this.invalidate();
    } else {
      const key = data.length === 1 ? data : decodeKittyPrintable(data);
      if (key === "n") this.openField("message");
      else if (key === "j" || matchesKey(data, "ctrl+j")) this.list.handleInput("\x1b[B");
      else if (key === "k" || matchesKey(data, "ctrl+k")) this.list.handleInput("\x1b[A");
      else this.list.handleInput(data);
    }
    this.tui.requestRender();
  }

  private openField(kind: "message" | "rule"): void {
    // Leave the highlight on the row that opened it so the list shows what Enter will do.
    const row = kind === "rule" ? this.a.options.indexOf(this.a.editRow ?? "") : this.a.options.length;
    this.list.setSelectedIndex(row >= 0 ? row : this.a.options.length);
    this.fieldKind = kind;
    this.editing = true;
    this.emptyMessage = false;
    this.message.setText(this.drafts[kind]);
    beginComposition(this.message);
    this.message.focused = this.hasFocus;
    this.tui.requestRender();
  }

  private closeField(): void {
    if (this.editing) this.drafts[this.fieldKind] = this.message.getText();
    this.editing = false;
    this.emptyMessage = false;
    this.message.focused = false;
    this.tui.requestRender();
  }

  private submitField(raw: string): void {
    const text = raw.trim();
    if (!text) {
      // An empty field stays open; plain Block, or the old rule, is one Esc away.
      this.message.setText(raw);
      this.emptyMessage = true;
      beginComposition(this.message);
      this.tui.requestRender();
      return;
    }
    if (this.fieldKind === "rule") this.finish({ choice: this.a.editRow ?? this.refuse, edited: text });
    else this.finish({ choice: this.refuse, message: text });
  }

  private finish(answer: ApprovalAnswer | undefined): void {
    if (this.finished) return;
    this.finished = true;
    this.signal?.removeEventListener("abort", this.onAbort);
    try { this.message.dispose?.(); } catch { /* Disposal must not strand the approval. */ }
    this.done(answer);
  }

  render(width: number): string[] {
    const body = this.root.render(width);
    return [...body, ...this.footer.render(width)];
  }

  invalidate(): void {
    this.paint();
    this.root.invalidate();
    this.footer.invalidate();
  }
}
