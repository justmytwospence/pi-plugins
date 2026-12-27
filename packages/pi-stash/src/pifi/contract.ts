// Copied from PiFi packages/adapter-sdk/src/contract.ts (contract v2 + composer.suggestions.v2 + adapter.commands.v1 + composer.footer.v1 + interaction.display.v1 + adapter.ui.v3 + plugin.state.v1 + adapter.ui.v4 + adapter.ui.v5 + adapter.ui.v6 + quota.windows.v1).
// One identical copy per adapter directory (scripts/test-contracts.mjs); adapters use it
// with `import type` only, so nothing is imported at run time. Refresh every copy from a PiFi release.
/**
 * The PiFi adapter contract (version 2) as plain types, with no imports.
 *
 * An adapter that ships inside a Pi package cannot import `@pifi/*` at run time. Copy this
 * file next to the adapter and use it with `import type`: Node strips it on load. It is checked
 * against the SDK's own types (`test/contract.test.ts`), so a copy taken from a release matches
 * that release.
 *
 * A host from before contract v2 still loads a v2 adapter: it never calls `toolView`, and it
 * rejects the v2 nodes and placements. `ctx.features` is undefined there, so guard with
 * `supports(ctx, feature)` and give the v1 shape otherwise.
 */

// ---------------------------------------------------------------------------
// Portable UI

export type Tone = "default" | "muted" | "success" | "warning" | "danger";
export type ActionTone = "default" | "primary" | "danger";

export interface FieldOption {
  value: string;
  label: string;
  description?: string;
  preview?: string;
}
export interface ShowIf {
  field: string;
  values: string[];
}
export type Field =
  | {
      kind: "select";
      name: string;
      label: string;
      options: FieldOption[];
      /** The option chosen when the form opens (its `value`); the order of `options` stays as given. */
      initial?: string;
      allowOther?: { label: string; placeholder?: string };
      showIf?: ShowIf;
    }
  | {
      kind: "multiselect";
      name: string;
      label: string;
      options: FieldOption[];
      allowOther?: { label: string; placeholder?: string };
      min?: number;
      max?: number;
      showIf?: ShowIf;
    }
  | {
      kind: "text";
      name: string;
      label: string;
      placeholder?: string;
      multiline?: boolean;
      prefill?: string;
      showIf?: ShowIf;
    };

export type UIRef =
  | { kind: "file"; path: string }
  | { kind: "session"; sessionId: string }
  | { kind: "task"; taskId: string }
  | { kind: "native_session"; hostId: string; sessionFile: string }
  /** `ui.nodes.v2`: an http(s) link. */
  | { kind: "url"; url: string };

/** `adapter.ui.v3`: what the client does after an action succeeded. */
export interface ActionEffects {
  /** Append this text to the session's composer draft. */
  insert?: string;
  /** Send `{ draft }` (the composer text) as the action's payload; clear the draft afterwards. */
  takeDraft?: boolean;
  /** Open this adapter's `session.panel` contribution (by id). */
  openPanel?: string;
}

/** `ui.nodes.v2` */
export interface ChecklistItem {
  text: string;
  state: "todo" | "doing" | "done" | "skipped";
  note?: string;
}
/** `ui.nodes.v2` */
export interface UIRow {
  title: string;
  status?: string;
  tone?: Tone;
  meta?: string;
  ref?: UIRef;
  /** `composer.footer.v1`: inline per-row action buttons dispatched to `onAction`. */
  actions?: ({
    id: string;
    label: string;
    tone?: ActionTone;
    disabled?: boolean;
  } & ActionEffects)[];
}

export type UINode =
  | { t: "text"; text: string; tone?: Tone }
  | { t: "markdown"; text: string }
  | { t: "code"; text: string; lang?: string }
  | { t: "diff"; patch: string }
  | { t: "list"; items: UINode[]; ordered?: boolean }
  | { t: "table"; columns: string[]; rows: string[][] }
  /** `open: false` starts a collapsible section closed (`ui.nodes.v2`). */
  | { t: "section"; title?: string; collapsible?: boolean; open?: boolean; children: UINode[] }
  | { t: "tabs"; tabs: { id: string; label: string; children: UINode[] }[] }
  | { t: "progress"; label: string; value?: number; status?: "running" | "ok" | "error" }
  | { t: "ref"; ref: UIRef; label: string }
  | { t: "form"; formId: string; fields: Field[]; submitLabel: string; cancelLabel?: string }
  | {
      t: "confirm";
      message: string;
      confirmLabel: string;
      cancelLabel: string;
      destructive?: boolean;
    }
  | {
      t: "actions";
      label?: string;
      layout?: "row" | "segmented";
      actions: ({
        id: string;
        label: string;
        tone?: ActionTone;
        active?: boolean;
        disabled?: boolean;
      } & ActionEffects)[];
    }
  /** `ui.nodes.v2`: the four below. */
  | { t: "checklist"; items: ChecklistItem[] }
  | { t: "facts"; items: { label: string; value: string; mono?: boolean }[] }
  | { t: "rows"; rows: UIRow[] }
  | { t: "badge"; text: string; tone?: Tone }
  /** `adapter.ui.v3`: the tail of a log file on the host, polled while `live`. */
  | { t: "log"; path: string; live?: boolean };

export type FormValue = string | string[] | { other: string };
export type InteractionResponse =
  | { kind: "form"; values: Record<string, FormValue> }
  | { kind: "confirm"; confirmed: boolean }
  | { kind: "action"; actionId: string }
  | { kind: "cancel" };

// ---------------------------------------------------------------------------
// Tool views (`tool.views.v1`)

export type ToolKind = "read" | "edit" | "write" | "command" | "search" | "other";

/**
 * A tool call's row. Every field is optional and overrides what the client derives from the
 * tool's name and arguments (its name in mono and its first string argument).
 */
export interface ToolViewData {
  kind?: ToolKind;
  /** Finished: "Asked", "Updated todo". At most 40 characters. */
  verb?: string;
  /** Running: "Asking". Defaults to `verb`. */
  activeVerb?: string;
  /** What the call acted on, shown in mono. At most 500 characters. */
  target?: string;
  /** Up to six short facts after the target ("3 items"), 80 characters each. */
  meta?: string[];
  stat?: { added: number; removed: number };
  /** Shown when the row is opened, in place of the arguments. No forms or confirms. */
  detail?: UINode;
  /** Do not draw the row: a dock question or a tracker already stands for the call. */
  hide?: boolean;
}

// ---------------------------------------------------------------------------
// Contributions

export type ContributionPlacement =
  | "sidebar.header"
  | "sidebar.footer"
  | "session.panel"
  | "composer.pill"
  /** `adapter.trackers.v1`: a live summary above the input that opens `node`. */
  | "composer.tracker"
  /** `composer.suggestions.v1`: an editable next-prompt or command suggestion in the composer. */
  | "composer.suggestion"
  /** `adapter.trackers.v1`: a short word (text or badge node, 24 characters) on the session's navigator row. */
  | "session.badge"
  | "palette.item"
  | "slash.command"
  /** `adapter.ui.v3`: one action in the composer's + menu (an `actions` node with one action). */
  | "composer.action"
  /** `adapter.ui.v4`: a key that runs one action (an `actions` node with one action) plus `keys`. */
  | "keyboard.shortcut"
  /** `adapter.ui.v6`: the session's Pi edits its prompt this way. */
  | "composer.editor";

/** Coordinated footer placement tier (`composer.footer.v1`). */
export type TrackerRole = "activity" | "control" | "metric";

/** Optional 1-tap inline action button beside a `composer.tracker` item (`composer.footer.v1`). */
export interface TrackerQuickAction {
  id: string;
  label: string;
  tone?: ActionTone;
}

/** `adapter.ui.v5`: a tracker's static colour. */
export type TrackerTone = "neutral" | "accent" | "info" | "success" | "warning" | "danger";
/** `adapter.ui.v5`: a named icon drawn before a tracker's text. */
export type TrackerIcon =
  | "hammer"
  | "map"
  | "message-circle"
  | "list-checks"
  | "shield"
  | "zap"
  | "eye"
  | "bot"
  | "terminal"
  | "git-branch"
  | "book-open"
  | "clock";

/** `quota.windows.v1`: one limit of a subscription. */
export interface TrackerQuotaWindow {
  /** Stable within the account: which limit this is. 1 to 80 characters. */
  key: string;
  /** 1 to 80 characters. */
  label: string;
  /** 0 to 100. */
  usedPct: number;
  /** When the provider reported it (epoch milliseconds, whole), not when it was drawn. */
  observedAt: number;
  /** Epoch milliseconds, whole. */
  resetAt?: number;
}

/** `quota.windows.v1`: readings of one account's subscription limits. */
export interface TrackerQuota {
  /** Lowercase slug, at most 40 characters. */
  provider: string;
  /** Which sign-in it was read with, such as "pi" or "claude-code": a lowercase slug. */
  source: string;
  /** 64 lowercase hex digits: opaque, and the same for one account on every host. */
  accountKey?: string;
  /** 1 to 16. */
  windows: TrackerQuotaWindow[];
}

/** What a `composer.tracker` shows beside its title. */
export interface TrackerSummary {
  /** Progress or a count: "2/5", "3". At most 32 characters. */
  count?: string;
  status?: "idle" | "running" | "ok" | "error" | "attention";
  /** The step in progress. At most 160 characters. */
  step?: string;
  /** `composer.footer.v1`: placement tier coordinated by PiFi (default "activity"). */
  role?: TrackerRole;
  /** `composer.footer.v1`: optional 1-tap inline action button beside the item. */
  quickAction?: TrackerQuickAction;
  /** `adapter.ui.v3`: false = the chip opens nothing. */
  detail?: boolean;
  /** `adapter.ui.v5`: a static colour for the chip. */
  tone?: TrackerTone;
  /** `adapter.ui.v5`: an icon drawn before the chip's text. */
  icon?: TrackerIcon;
  /** `quota.windows.v1`: the limits behind this tracker, for PiFi's forecasts. Never shown. */
  quota?: TrackerQuota;
}

/** Editable prompt or command text offered by a `composer.suggestion` contribution. */
export interface ComposerSuggestion {
  /** Exact text inserted into the composer when accepted (never auto-sent). */
  text: string;
  /** Presentation hint (default "prompt"). */
  kind?: "prompt" | "command";
  /**
   * `composer.suggestions.v2`: one-shot terminal input that puts the offered command in Pi's empty
   * editor. Exactly `ESC [ > 7733 ; <1 to 12 digits> ~`, new for each offer, checked by the plugin
   * on arrival. Never together with `submit`.
   */
  accept?: string;
  /** `composer.suggestions.v2`: the same form of input, which submits the accepted, unchanged command. */
  submit?: string;
}

/** `adapter.ui.v6`: how the session's Pi edits its prompt. */
export interface ComposerEditor {
  mode: "vim";
}

export interface AdapterContribution {
  placement: ContributionPlacement;
  /** 1 to 100 characters. A tracker's label. */
  title: string;
  node: UINode;
  /** 1 to 2,000 characters of plain text for clients that cannot draw the node. */
  mobileFallback: string;
  order?: number;
  /** Required when `node` has a form or confirm; never on a pill or badge. */
  actionId?: string;
  /** `composer.tracker` only. */
  tracker?: TrackerSummary;
  /** `composer.suggestion` only. */
  suggestion?: ComposerSuggestion;
  /** `session.panel` only. */
  state?: unknown;
  /** `slash.command` only. */
  name?: string;
  /** `palette.item` only. */
  keywords?: string[];
  /** `composer.editor` only. */
  editor?: ComposerEditor;
  /** `keyboard.shortcut` only: lowercase Pi key id such as `shift+tab`, `alt+a` or `ctrl+s`. */
  keys?: string;
}

/** `adapter.ui.v4`: what an action reports back; the client shows `message` as a toast. */
export interface ActionOutcome {
  /** At most 300 characters. */
  message?: string;
  tone?: "success" | "info" | "error";
}

// ---------------------------------------------------------------------------
// Pi dialogs and claims

export type PiUiMethod = "select" | "confirm" | "input" | "editor";
export type PiUiRequest =
  | {
      id: string;
      method: "select";
      title: string;
      options: string[];
      /** The option to preselect, when the extension named one (PiFi's `initial` dialog option). */
      initial?: string;
      timeout?: number;
    }
  | { id: string; method: "confirm"; title: string; message: string; timeout?: number }
  | { id: string; method: "input"; title: string; placeholder?: string; timeout?: number }
  | { id: string; method: "editor"; title: string; prefill?: string };
export type PiUiResponse = { value: string } | { confirmed: boolean } | { cancelled: true };

export type AnswerMatcher =
  | { method?: PiUiMethod | PiUiMethod[]; titleIncludes?: string; titleStartsWith?: string }
  | ((req: PiUiRequest) => boolean);
export type AnswerSource = PiUiResponse | ((req: PiUiRequest) => PiUiResponse | undefined);
export interface QueuedStep {
  match: AnswerMatcher;
  response: AnswerSource;
}
export type ClaimResponse = PiUiResponse | { sequence: (PiUiResponse | QueuedStep)[] };

/**
 * What a dialog is (`interaction.kinds.v1`). A question hides its tool call's row and takes
 * number keys; an approval keeps the row and is never answered by a key; a plan is read first.
 */
export type InteractionKind = "question" | "approval" | "plan";

/**
 * How much room a dialog wants when it becomes the current one (`interaction.display.v1`):
 * `full` covers the chat pane, `dock` keeps it above the composer.
 */
export type InteractionDisplay = "dock" | "full";

export interface Claim {
  title: string;
  presentation: UINode;
  toPiResponse(resp: InteractionResponse): ClaimResponse | Promise<ClaimResponse>;
  ownerToolCallId?: string;
  kind?: InteractionKind;
  display?: InteractionDisplay;
}

// ---------------------------------------------------------------------------
// Hooks

export interface ToolStartEvent {
  toolCallId: string;
  name: string;
  args: unknown;
}
export interface ToolUpdateEvent extends ToolStartEvent {
  partialResult: unknown;
  details?: unknown;
}
export interface ToolEndEvent extends ToolStartEvent {
  result: unknown;
  isError: boolean;
  details?: unknown;
}
/** The tool as `toolCard` and `toolView` see it: running (no result yet) or finished. */
export interface ToolInfo {
  toolCallId: string;
  name: string;
  args: unknown;
  result?: unknown;
  isError?: boolean;
  details?: unknown;
}
export interface SessionEntryInfo {
  type: string;
  customType?: string;
  data?: unknown;
  [key: string]: unknown;
}
export interface CustomMessageInfo {
  customType: string;
  content: unknown;
  display?: boolean;
  details?: unknown;
}

export type AdapterFeature =
  | "tool.views.v1"
  | "ui.nodes.v2"
  | "adapter.trackers.v1"
  | "interaction.kinds.v1"
  | "interaction.display.v1"
  | "composer.suggestions.v1"
  | "composer.suggestions.v2"
  | "adapter.commands.v1"
  | "composer.footer.v1"
  | "adapter.ui.v3"
  | "plugin.state.v1"
  | "adapter.ui.v4"
  | "adapter.ui.v5"
  | "adapter.ui.v6"
  | "quota.windows.v1";

export interface AdapterContext {
  readonly sessionId: string;
  readonly adapterId: string;
  readonly state: {
    get<T = unknown>(key: string): T | undefined;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    keys(): string[];
  };
  /** Undefined on a host from before contract v2. */
  readonly features?: readonly string[];
  setPanel(
    slot: string,
    node: UINode | null,
    opts?: { title?: string; mobileFallback?: string | null; state?: unknown },
  ): void;
  setContribution(id: string, contribution: AdapterContribution | null): void;
  attention(
    reason:
      | "needs_input"
      | "failed"
      | "ready_for_review"
      | "unsupported_interaction"
      | "host_unreachable"
      | "cache_expiring",
    summary: string,
  ): void;
  linkSubagent(link: {
    runId: string;
    label: string;
    status: string;
    sessionFile: string | null;
  }): void;
  queueAnswers(
    matcher: AnswerMatcher,
    responses: AnswerSource[],
    opts?: { toolCallId?: string },
  ): void;
  /** `adapter.commands.v1`: dispatch a single-line Pi slash command (at most 16,000 characters) from `onAction`. */
  runCommand?(command: string): void;
  log(level: "debug" | "info" | "warning" | "error", message: string): void;
}

type Maybe<T> = T | Promise<T>;
// biome-ignore lint/suspicious/noConfusingVoidType: hooks without a return statement are fine
type Presented = boolean | undefined | void;

export interface ServerAdapter {
  onRestore?(ctx: AdapterContext): Maybe<void>;
  toolCard?(tool: ToolInfo, ctx: AdapterContext): Maybe<UINode | undefined>;
  /** `tool.views.v1`: called when the call starts and again when it ends. */
  toolView?(tool: ToolInfo, ctx: AdapterContext): Maybe<ToolViewData | undefined>;
  customMessageCard?(message: CustomMessageInfo, ctx: AdapterContext): Maybe<UINode | undefined>;
  claimInteraction?(req: PiUiRequest, ctx: AdapterContext): Maybe<Claim | undefined>;
  onToolStart?(e: ToolStartEvent, ctx: AdapterContext): Maybe<void>;
  onToolUpdate?(e: ToolUpdateEvent, ctx: AdapterContext): Maybe<void>;
  onToolEnd?(e: ToolEndEvent, ctx: AdapterContext): Maybe<void>;
  onEntry?(entry: SessionEntryInfo, ctx: AdapterContext): Maybe<void>;
  onCustomMessage?(m: CustomMessageInfo, ctx: AdapterContext): Maybe<void>;
  onStatus?(key: string, text: string | undefined, ctx: AdapterContext): Maybe<Presented>;
  onWidget?(key: string, lines: string[] | undefined, ctx: AdapterContext): Maybe<Presented>;
  /** `plugin.state.v1`: structured state a plugin published on `pifi.state.v1` (undefined = cleared). */
  onPluginState?(key: string, value: unknown, ctx: AdapterContext): Maybe<void>;
  onAction?(actionId: string, payload: unknown, ctx: AdapterContext): Maybe<void | ActionOutcome>;
}

/** Whether this host's contract has a v2 feature. False on every host from before v2. */
export type Supports = (ctx: Pick<AdapterContext, "features">, feature: AdapterFeature) => boolean;
