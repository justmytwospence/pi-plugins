// pi-next-prompt: after a run, suggests the prompt you would most likely send next, the way Claude
// Code does: dim ghost text inside the empty editor, Tab (or Right) fills it in, typing hides it
// and clearing the editor again brings it back. The main model writes the suggestion itself, in a last `<next>…</next>` line it
// adds only when one next step is obvious (a short standing prompt section asks for it). The line
// is stripped before the message is stored, so it never reaches the transcript or later context;
// Jev vets it before it is shown and fails open.
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type KeyId, type TUI, getKeybindings, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { loadConfig } from "./config.ts";
import { type ClassifierQuestion, type JevConfig, askJev, bool } from "./jev.ts";
import { SYSTEM1_CHANGED, installSystem1Notifications, provenanceOf, resolveSystem1Target, type System1DecisionProvenance } from "./system1.js";
import { INSTRUCTION, INTERACTIVE_INSTRUCTION, LAYOUT_GUIDELINE, OFFER_ETIQUETTE, PROMPT_OFFER_INSTRUCTION, RPC_TERMINAL_INSTRUCTION, extractNext } from "./tag.ts";
import { clip, clipTail, messageText } from "./transcript.ts";

export interface NextPromptConfig extends Record<string, unknown> {
  enabled: boolean;
  acceptKeys: string[];
  maxChars: number;
  jev: JevConfig & { threshold: number };
}

export const DEFAULT_CONFIG: NextPromptConfig = {
  enabled: true,
  acceptKeys: ["tab", "right"],
  maxChars: 0,
  jev: { enabled: true, provider: "typesafe", model: "jev-latest", timeoutMs: 2_500, threshold: 0.6 },
};

export const SECTION = "next_prompt";
export const OFFER_ENTRY = "next-prompt:offer";
const WIDGET_KEY = "next-prompt";
const PROBE_KEY = "next-prompt-probe";
/** The editor's software cursor on an empty line: a reverse-video space. */
const EMPTY_CURSOR = "\x1b[7m \x1b[0m";
/** Where the hardware cursor goes; editors that use it (pi-vim) drop the software cursor. */
const CURSOR_MARKER = "\x1b_pi:c\x07";

const hasCursor = (line: string) => line.includes(EMPTY_CURSOR) || line.includes(CURSOR_MARKER);

/**
 * Put `text` as ghost text where the editor draws its cursor on an empty line: the cursor sits on
 * the first character, the rest is dim, with no hint (Tab or Right accepts). Returns undefined when the line has no cursor.
 */
export function ghostLine(line: string, text: string, width: number, dim: (s: string) => string) {
  if (text === "") return undefined;
  let body: string;
  const soft = line.indexOf(EMPTY_CURSOR);
  if (soft !== -1) {
    const [first, ...rest] = [...text];
    body = `${line.slice(0, soft)}\x1b[7m${first}\x1b[0m${dim(rest.join(""))}`;
  } else {
    const hard = line.indexOf(CURSOR_MARKER);
    if (hard === -1) return undefined;
    // The terminal's own cursor lands on the first character.
    body = `${line.slice(0, hard + CURSOR_MARKER.length)}${dim(text)}`;
  }
  const rightPad = /^ */.exec(line)![0].length;
  const clipped = truncateToWidth(body, Math.max(1, width - rightPad));
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

/** An explicit offer carried across /reload, which replaces this extension instance. */
const RELOAD_CARRY = Symbol.for("pi-plugins.next-prompt.reload-carry.v1");
type ReloadCarry = { session: string | undefined; kind: "prompt" | "terminal"; text: string; acknowledged: boolean; at: number };
const carryStore = globalThis as { [RELOAD_CARRY]?: ReloadCarry };
const sessionKey = (ctx: ExtensionContext | undefined) => {
  const manager = (ctx as { sessionManager?: { getSessionFile?(): string | undefined; getSessionId?(): string } } | undefined)?.sessionManager;
  return manager?.getSessionFile?.() ?? manager?.getSessionId?.();
};

/** Told to the model on its next turn when an explicit offer left the editor without being accepted. */
export const withdrawnNotice = (kind: "prompt" | "terminal", reason: string) =>
  `Your earlier offer_${kind} suggestion is no longer in the user's editor (${reason === "input" ? "the user's message cleared it" : `removed: ${reason}`}). ` +
  `A displayed status from an earlier turn does not mean it is still there. Do not say it is in their prompt; re-offer it only if the user asks for it again.`;

/**
 * `ghostLine` for a suggestion of several lines (a long shell command split with continuations):
 * the first line at the cursor, the rest below it, aligned with the cursor column. Undefined without a cursor.
 */
export function ghostLines(line: string, text: string, width: number, dim: (s: string) => string): string[] | undefined {
  const [first = "", ...rest] = text.split("\n");
  const head = ghostLine(line, first, width, dim);
  if (head === undefined || rest.length === 0) return head === undefined ? undefined : [head];
  const at = [line.indexOf(EMPTY_CURSOR), line.indexOf(CURSOR_MARKER)].filter(i => i !== -1).sort((a, b) => a - b)[0]!;
  const indent = " ".repeat(visibleWidth(line.slice(0, at).replaceAll(CURSOR_MARKER, "")));
  const rightPad = /^ */.exec(line)![0].length;
  return [head, ...rest.map(part => {
    const clipped = truncateToWidth(`${indent}${dim(part)}`, Math.max(1, width - rightPad));
    return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
  })];
}

const SURFACE = Symbol.for("pi-plugins.editor-surface.v1");
const MODE = Symbol.for("pi-plugins.editor-mode.v1");
type Renderable = { render(width: number): string[]; getText(): string; onChange?: (text: string) => void; isShowingAutocomplete?(): boolean; [SURFACE]?: string; [MODE]?: () => { state: string; autocomplete?: boolean } };

export const QUESTIONS: Record<string, ClassifierQuestion> = {
  useful: {
    type: "bool",
    instructions:
      "A coding agent finished answering `last_user_prompt` with a response ending in `assistant_text_tail`, and proposes `suggestion` as the user's next message. " +
      "Is the suggestion a concrete, non-generic request to the agent that follows from the response, is not already done, and the user would plausibly send next? " +
      "A suggestion telling the user to do something themselves (open a page, check a device, confirm something by hand) is not a message to the agent.",
    criteria: {
      true: "A specific, useful next step the user would likely send",
      false: "Generic, already done, unrelated, a guess among several options, or a task for the user to do by hand",
    },
  },
};

export interface Pending {
  suggestion: string;
  userPrompt: string;
  assistantTail: string;
}

export interface Verdict {
  show: boolean;
  reason: string;
  provenance?: System1DecisionProvenance;
}

/** What the vet tells Jev about a suggestion: the prompt and the response's tail, clipped, and the suggestion. */
export function vetState(pending: Pending): Record<string, unknown> {
  return {
    last_user_prompt: clip(pending.userPrompt, 1_500),
    assistant_text_tail: clipTail(pending.assistantTail, 2_000),
    suggestion: pending.suggestion,
  };
}

/** Jev's vote on a suggestion. Shown when Jev is off or unavailable: the model already abstains on its own. */
export async function vet(registry: unknown, config: NextPromptConfig["jev"], pending: Pending, signal?: AbortSignal): Promise<Verdict> {
  if (!config.enabled) return { show: true, reason: "judge off" };
  const outcome = await askJev(registry, config, vetState(pending), QUESTIONS, signal);
  if (!outcome.ok) return { show: true, reason: `judge unavailable (${outcome.reason}), shown anyway` };
  const provenance = provenanceOf(outcome);
  const p = bool(outcome.answers, "useful");
  if (p === undefined) return { show: true, reason: "judge gave no answer, shown anyway", provenance };
  return { show: p >= config.threshold, reason: `judge ${p.toFixed(2)} ${p >= config.threshold ? ">=" : "<"} ${config.threshold}`, provenance };
}

type Block = { type?: string; text?: string };

type DiagnosticState = {
  offerId: number | null; generation: number; busy: boolean; settled: boolean; suspended: boolean;
  focus: string; editorEmpty: boolean | null; patchCurrent: boolean;
};
type RenderObservation = DiagnosticState & { surface: "ghost" | "widget" | "portable"; visible: boolean; reason: string };
type DiagnosticEvent = DiagnosticState & { event: string; reason: string };
export interface Diagnostics {
  state: DiagnosticState;
  before: RenderObservation | null;
  after: RenderObservation | null;
  trace: DiagnosticEvent[];
  enabled: boolean; ui: string; offer: string; explicit: string; lastExplicit: string;
  instruction: string; tag: string; vet: string; outcome: string | undefined; ready: boolean;
  provenance?: System1DecisionProvenance;
}

const offerLabel = (state: DiagnosticState) => state.offerId === null ? `generation ${state.generation}` : `offer #${state.offerId}/generation ${state.generation}`;
const diagnosticFlags = (state: DiagnosticState) =>
  `${state.busy ? "busy" : "idle"}/${state.settled ? "settled" : "unsettled"}; focus: ${state.focus}; editor: ${state.editorEmpty === null ? "unavailable" : state.editorEmpty ? "empty" : "nonempty"}; wrapper: ${state.patchCurrent ? "current" : "not current"}`;
const renderObservation = (phase: string, observation: RenderObservation | null) => observation
  ? `${phase} ${offerLabel(observation)}: ${observation.surface} ${observation.visible ? "included in component output" : `not included (${observation.reason})`}`
  : `${phase}: not observed`;
const wrapDiagnostics = (lines: string[], width: number) => lines.flatMap(line => wrapTextWithAnsi(line, Math.max(1, width))).join("\n");

/** Pure presentation: never renders the editor or changes an offer. Lines may wrap on narrow screens. */
export function statusLines(info: Diagnostics): string[] {
  return [
    `next-prompt ${info.enabled ? "on" : "off"}; UI: ${info.ui}`,
    `Offer: ${info.offer}${info.explicit ? `; ${info.explicit}` : ""}`,
    `Focus: ${info.state.focus}; editor: ${info.state.editorEmpty === null ? "unavailable" : info.state.editorEmpty ? "empty" : "nonempty (draft)"}`,
    `Turn: ${info.state.busy ? "busy" : "idle"}, ${info.state.settled ? info.outcome ?? "settled" : info.outcome ? `${info.outcome} (before settlement)` : "not settled"}; acceptance: ${info.ready ? "ready" : "not ready"}`,
    `Last explicit: ${info.lastExplicit}`,
    `Render: ${renderObservation("before settlement", info.before)}; ${renderObservation("after settlement", info.after)}`,
    `Automatic: instruction ${info.instruction}; ${info.tag}; vet ${info.vet}`,
    "History: /next-prompt trace",
  ];
}

/** Page one contains the newest four events, ordered chronologically within each page. */
export function traceLines(info: Diagnostics, page: number): string[] {
  const pages = Math.max(1, Math.ceil(info.trace.length / 4));
  const end = info.trace.length - (page - 1) * 4;
  const start = Math.max(0, end - 4);
  return [
    `next-prompt trace ${page}/${pages} (frozen snapshot)`,
    ...info.trace.slice(start, end).map((event, index) =>
      `${start + index + 1}. ${event.event} (${offerLabel(event)}): ${event.reason}; ${diagnosticFlags(event)}`),
    ...(info.trace.length ? [] : ["No events retained."]),
    `Render: ${renderObservation("before settlement", info.before)}`,
    `Render: ${renderObservation("after settlement", info.after)}`,
    ...(page < pages ? [`older: /next-prompt trace ${page + 1}`] : []),
  ];
}

/** `pifi.state.v1` key of the live shell handoff. */
export const HANDOFF_STATE = "next-prompt";
/** What a client may send to the terminal for a shell offer: `accept` while offered, then `submit`. */
export interface Handoff { version: 1; text: string; accept?: string; submit?: string }
/** A private control sequence with a random number: no key sends it, and it names one step of one offer. */
const HANDOFF_INPUT = /^\x1b\[>7733;\d+~$/u;
const handoffInput = () => `\x1b[>7733;${Math.floor(Math.random() * 1e12)}~`;

/** Strip the tag lines from an assistant message. Returns the replacement (if changed) and the suggestion. */
export function processAssistant(message: { role?: string; content?: unknown }, maxChars: number) {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return { suggestion: undefined, replacement: undefined };
  let suggestion: string | undefined;
  let changed = false;
  const content = (message.content as Block[]).map((block) => {
    if (block?.type !== "text" || typeof block.text !== "string") return block;
    const out = extractNext(block.text, maxChars);
    if (!out.found) return block;
    changed = true;
    suggestion = out.suggestion;
    return { ...block, text: out.text };
  });
  return { suggestion, replacement: changed ? { ...message, content } : undefined };
}

export default function nextPrompt(pi: ExtensionAPI) {
  installSystem1Notifications(pi);
  let config: NextPromptConfig = DEFAULT_CONFIG;
  let sessionOn = true;
  let ui: ExtensionUIContext | undefined;
  let unsubscribe: (() => void) | undefined;
  let userPrompt = "";
  let pending: Pending | undefined;
  let outcome: string | undefined;
  let settled = false;
  let explicitTakenThisTurn = false;
  /** The suggestion on offer until the next prompt is sent; `shown` is set while it is on screen. */
  let offered: string | undefined;
  let shown: string | undefined;
  let suspended = false;
  // Which extension offered the current suggestion through `prompt:offer` (undefined: the model's own).
  let offerSource: string | undefined;
  // A turn is running: offers from other extensions wait for the user's next idle moment.
  let busy = false;
  let generation = 0;
  let vetting: { generation: number; key: string; controller: AbortController } | undefined;
  let automaticOffer: { generation: number; key: string } | undefined;
  type Surface = "ghost" | "widget" | "portable";
  type OfferKind = "prompt" | "terminal";
  type OfferDetails = { status: "displayed" | "queued" | "blocked"; kind?: OfferKind; text?: string; reason?: string; surface?: Surface; acceptAfterTurn?: boolean };
  type ExplicitOffer = { id: number; kind: OfferKind; text: string; surface?: Surface; acknowledged: boolean; queued: boolean; finish?: (details: OfferDetails) => void };
  let explicit: ExplicitOffer | undefined;
  let lastExplicit = "none yet";
  // An explicit offer that left the editor without being accepted; the next turn's prompt says so.
  let withdrawn: { kind: OfferKind; reason: string } | undefined;
  const blocked = (reason: string): OfferDetails => ({ status: "blocked", reason });
  const displayed = (offer: ExplicitOffer): OfferDetails => ({ status: "displayed", kind: offer.kind, text: offer.text, surface: offer.surface, acceptAfterTurn: false });
  let lastTag = "none yet";
  let instruction = "not evaluated yet";
  let uiState = "not attached";
  let rpcUi = false;
  let publishedOfferKey = "";
  // A shell offer in the terminal, for PiFi's Accept and Submit buttons: live state only, never saved.
  let handoff: Handoff | undefined;
  let publishedHandoff: string | undefined;
  const publishHandoff = (next: Handoff | undefined) => {
    handoff = next;
    const json = next && JSON.stringify(next);
    if (json === publishedHandoff) return;
    publishedHandoff = json;
    try { pi.events?.emit?.("pifi.state.v1", { key: HANDOFF_STATE, value: next }); } catch { /* optional host */ }
  };
  const publishOffer = (offer: { text: string; kind: "prompt" | "command" } | null) => {
    // State first: a client then never shows an offer without its controls.
    if (offer && !(handoff?.accept && handoff.text === offer.text)) {
      publishHandoff(ui && /^!!?i\s/u.test(offer.text) ? { version: 1, text: offer.text, accept: handoffInput() } : undefined);
    }
    const key = offer ? `${offer.kind}:${offer.text}` : "";
    if (key === publishedOfferKey) return;
    publishedOfferKey = key;
    try {
      pi.appendEntry(OFFER_ENTRY, offer ? { version: 1, text: offer.text, kind: offer.kind } : { version: 1, text: null });
    } catch {
      // Session may not accept entries during shutdown or in minimal unit harnesses.
    }
  };
  const suggestionKind = (text: string): "prompt" | "command" =>
    // Shell input of either form is never a chat message a client may send.
    explicit?.kind === "terminal" || /^!!?i\s/u.test(text) || text.startsWith("/") ? "command" : "prompt";
  /** A process that died mid-offer left it in the session, where clients still read it as live. */
  const adoptPublishedOffer = (ctx: ExtensionContext) => {
    const branch = (ctx.sessionManager?.getBranch?.() ?? []) as Array<{ type?: string; customType?: string; data?: { text?: unknown; kind?: unknown } }>;
    const last = branch.findLast((entry) => entry.type === "custom" && entry.customType === OFFER_ENTRY);
    if (last) publishedOfferKey = typeof last.data?.text === "string" ? `${String(last.data.kind)}:${last.data.text}` : "";
  };
  let vetState = "not run";
  let vetProvenance: System1DecisionProvenance | undefined;
  let mainEditor: Renderable | undefined;
  let terminal: TUI | undefined;
  let observedMainEditors = new WeakSet<Renderable>();
  let patched: { editor: Renderable; render: Renderable["render"]; wrapper: Renderable["render"]; own: boolean; tui: TUI; enabled: boolean } | undefined;

  const focusedEditor = () => (terminal as (TUI & { getFocusedComponent?(): unknown }) | undefined)?.getFocusedComponent?.() as Renderable | undefined;
  const focusState = () => {
    const focused = focusedEditor();
    if (!focused) return "unavailable";
    if (focused[SURFACE] === "embedded") return "embedded editor";
    if (focused !== mainEditor && focused[SURFACE] !== "main" && !observedMainEditors.has(focused)) return "not main editor";
    if (focused.isShowingAutocomplete?.()) return "autocomplete";
    const mode = focused[MODE]?.();
    if (mode?.autocomplete) return "autocomplete";
    if (mode && !["normal", "insert"].includes(mode.state)) return `editor mode ${mode.state}`;
    return "main editor";
  };
  const mainFocused = (): Renderable | undefined => focusState() === "main editor" ? focusedEditor() : undefined;

  const active = () => sessionOn && config.enabled;

  // Observe the editor, not the ghost patch: concealed offers have no render surface.
  // Editors can inherit callbacks during replacement, and other plugins can wrap ours.
  const changeBindings = new Set<{
    enabled: boolean; previous: Renderable["onChange"]; wrapper: NonNullable<Renderable["onChange"]>;
    editors: Map<Renderable, boolean>;
  }>();
  let visibilityToken: object | undefined;
  const scheduleVisibility = () => {
    if (offered === undefined || !ui || visibilityToken) return;
    const token = visibilityToken = {};
    const mine = generation;
    const target = ui;
    queueMicrotask(() => {
      if (visibilityToken !== token) return;
      visibilityToken = undefined;
      if (mine === generation && ui === target) reconcileVisibility();
    });
  };
  const bindEditorChanges = (editor: Renderable) => {
    observedMainEditors.add(editor);
    for (const binding of changeBindings) {
      if (binding.enabled && editor.onChange === binding.wrapper) {
        if (!binding.editors.has(editor)) binding.editors.set(editor, Object.hasOwn(editor, "onChange"));
        return;
      }
    }
    const previous = editor.onChange;
    const binding = {
      enabled: true, previous, wrapper: onChange,
      editors: new Map([[editor, Object.hasOwn(editor, "onChange")]]),
    };
    function onChange(this: Renderable | undefined, text: string): void {
      if (binding.enabled && this && typeof this.getText === "function" && !binding.editors.has(this)) {
        binding.editors.set(this, Object.hasOwn(this, "onChange"));
        // Pi transfers the main editor's callback to replacement editors before
        // setting their text. That lineage identifies unmarked native replacements.
        observedMainEditors.add(this);
      }
      try { previous?.call(this, text); }
      finally {
        if (binding.enabled) {
          // An accepted command the user changed is theirs to submit.
          if (handoff?.submit && ui?.getEditorText() !== handoff.text) publishHandoff(undefined);
          scheduleVisibility();
        }
      }
    }
    changeBindings.add(binding);
    editor.onChange = binding.wrapper;
  };
  const releaseEditorChanges = () => {
    visibilityToken = undefined;
    observedMainEditors = new WeakSet();
    // Newest first: restore a chain of directly owned wrappers without leaving an active copy.
    for (const binding of [...changeBindings].reverse()) {
      binding.enabled = false;
      for (const [editor, own] of binding.editors) {
        if (editor.onChange !== binding.wrapper) continue;
        if (own) editor.onChange = binding.previous;
        else delete editor.onChange;
      }
    }
    changeBindings.clear();
  };

  // Memory-only scalar diagnostics; never capture suggestion, draft, key or rendered text.
  const snapshot = () => ({
    offerId: explicit?.id ?? null, generation, busy, settled, suspended,
    focus: focusState().startsWith("editor mode ") ? "editor mode" : focusState(),
    editorEmpty: ui ? ui.getEditorText() === "" : null,
    patchCurrent: !!patched && patched.editor.render === patched.wrapper,
  });
  let beforeSettlement: RenderObservation | undefined;
  let afterSettlement: RenderObservation | undefined;
  let traceSnapshot: Diagnostics | undefined;
  const trace: (ReturnType<typeof snapshot> & { event: string; reason: string })[] = [];
  const record = (event: string, reason: string) => {
    trace.push({ ...snapshot(), event, reason });
    if (trace.length > 32) trace.shift();
  };
  const observe = (surface: Surface, visible: boolean, reason: string) => {
    const observation = { ...snapshot(), surface, visible, reason };
    if (settled) afterSettlement = observation;
    else beforeSettlement = observation;
  };
  const editorBlocker = () => !mainFocused() ? "main editor lost focus" : "editor contains a draft";

  const unpatch = (reason: string) => {
    if (!patched) return;
    const patch = patched;
    const { editor, render, wrapper, own, tui } = patch;
    record("patch-removal", editor.render === wrapper ? reason : "render wrapper replaced");
    patch.enabled = false;
    patched = undefined;
    if (editor.render === wrapper) {
      if (own) editor.render = render;
      else delete (editor as Partial<Renderable>).render;
    }
    tui.requestRender();
  };

  /** Take the suggestion off screen but keep it on offer, for when the editor is empty again. */
  const conceal = (reason: string) => {
    if (shown === undefined && !suspended) return;
    suspended = false;
    record("conceal", reason);
    shown = undefined;
    unpatch(reason);
    ui?.setWidget(WIDGET_KEY, undefined);
  };

  const hide = (reason: string) => {
    visibilityToken = undefined;
    record("hide", reason);
    const previous = explicit;
    explicit = undefined;
    if (previous) {
      lastExplicit = reason;
      withdrawn = reason === "accepted" || reason === "taken into stash" ? undefined
        : previous.acknowledged || previous.queued ? { kind: previous.kind, reason } : withdrawn;
      previous.finish?.(blocked(reason));
    }
    offered = undefined;
    offerSource = undefined;
    automaticOffer = undefined;
    conceal(reason);
    publishOffer(null);
    if (reason !== "accepted") publishHandoff(undefined);
  };

  // Events are an optimization: interactions and delayed completion always reread the target.
  // Only the automatic offer/request that owns this generation may be invalidated.
  const syncSystem1 = () => {
    if (!vetting && !automaticOffer) return;
    const key = resolveSystem1Target(config.jev).key;
    if (vetting && vetting.key !== key) {
      const stale = vetting;
      vetting = undefined;
      stale.controller.abort();
      if (generation === stale.generation) {
        generation++;
        vetState = "discarded (System 1 changed)";
        vetProvenance = undefined;
      }
    }
    if (automaticOffer && automaticOffer.key !== key && automaticOffer.generation === generation && !explicit && offerSource === undefined) {
      hide("System 1 changed");
    }
  };
  pi.events.on(SYSTEM1_CHANGED, syncSystem1);

  const queued = (offer: ExplicitOffer): OfferDetails => ({
    status: "queued", kind: offer.kind, text: offer.text,
    reason: ui?.getEditorText() !== "" ? "editor contains a draft" : "awaiting render acknowledgement",
  });
  const concealDraft = () => {
    conceal("editor contains a draft");
    if (!explicit) return;
    if (!explicit.queued) record("queue", "editor contains a draft");
    explicit.queued = true;
    explicit.finish?.(queued(explicit));
  };
  const reconcileVisibility = () => {
    syncSystem1();
    if (!active() || !ui || offered === undefined) return;
    const editor = mainFocused();
    if (editor) bindEditorChanges(editor);
    if (ui.getEditorText() !== "") concealDraft();
    else if (editor && shown === undefined && !suspended) show(offered);
  };

  const canSuspend = () => !!explicit?.acknowledged && settled && outcome === "completed" && !busy && active() && !!ui && ui.getEditorText() === "";
  const suspend = () => {
    if (suspended) return;
    suspended = true;
    shown = undefined;
    record("suspend", "main editor lost focus");
  };
  const renderBlocker = () => !active() ? "disabled" : !ui ? "UI unavailable"
    : ui.getEditorText() !== "" ? "editor contains a draft" : !mainFocused() ? "main editor lost focus" : undefined;
  // A render can outlive its offer, and focus can return before its queued cleanup runs.
  const queueInvalidation = (owner: ExplicitOffer) => {
    const mine = generation;
    queueMicrotask(() => {
      if (explicit !== owner || generation !== mine) return;
      const reason = renderBlocker();
      if (!reason) return;
      if (reason === "editor contains a draft") concealDraft();
      else if (reason === "main editor lost focus" && canSuspend()) suspend();
      else hide(reason);
    });
  };
  const renderExplicit = (owner: ExplicitOffer, surface: Surface) => {
    if (explicit !== owner || generation !== owner.id) return false;
    const reason = renderBlocker();
    if (reason) {
      if (reason === "main editor lost focus" && canSuspend()) suspend();
      else queueInvalidation(owner);
      observe(surface, false, suspended ? "suspended" : reason);
      return false;
    }
    return true;
  };
  const resume = (owner: ExplicitOffer | undefined, surface: Surface) => {
    if (!owner || !suspended) return;
    suspended = false;
    shown = owner.text;
    record("resume", surface);
  };

  // Keep acknowledgement independent of the tool waiter: a queued receipt can precede
  // the first actual output by arbitrarily long, and must not manufacture that output.
  const acknowledgeExplicit = (owner: ExplicitOffer, surface: Surface) => {
    if (owner.acknowledged) return;
    queueMicrotask(() => {
      if (explicit !== owner || generation !== owner.id || owner.acknowledged) return;
      if (ui?.getEditorText() !== "") { concealDraft(); return; }
      if (!active() || !mainFocused() || shown !== owner.text) {
        hide("offer invalidated before render acknowledgement");
        return;
      }
      owner.surface = surface;
      owner.acknowledged = true;
      record("acknowledge", surface);
      owner.finish?.(displayed(owner));
    });
  };

  /** Pi hands widget factories the TUI; a throwaway widget is the only way to reach it. */
  const grabTui = (target: ExtensionUIContext) => {
    let tui: TUI | undefined;
    target.setWidget(PROBE_KEY, (t) => {
      tui = t;
      return { render: () => [], invalidate: () => {} };
    }, { placement: "belowEditor" });
    target.setWidget(PROBE_KEY, undefined);
    return tui as TUI | undefined;
  };

  /** Draw the suggestion inside the focused editor by wrapping its render. False if that is not possible. */
  const ghost = (target: ExtensionUIContext, observed?: (surface: Surface) => void) => {
    terminal = grabTui(target) ?? terminal;
    const tui = terminal;
    const editor = mainFocused();
    if (!tui || !editor || typeof editor.render !== "function" || typeof editor.getText !== "function") return false;
    if (editor.getText() !== "") return false;
    const render = editor.render;
    const width = tui.terminal?.columns ?? 80;
    // An editor that draws no cursor at all gets the line below instead.
    if (!render.call(editor, width).some(hasCursor)) return false;
    const own = Object.prototype.hasOwnProperty.call(editor, "render");
    const patch = { editor, render, wrapper: render, own, tui, enabled: true };
    const owner = explicit;
    const wrapper = function (this: Renderable, w: number) {
      const lines = render.call(this, w);
      if (!patch.enabled) return lines;
      if (owner && !renderExplicit(owner, "ghost")) return lines;
      if (!mainFocused() || this.getText() !== "") {
        if (this.getText() !== "") scheduleVisibility();
        observe("ghost", false, editorBlocker());
        return lines;
      }
      const text = suspended ? owner?.text : shown;
      if (text === undefined) { observe("ghost", false, "not shown"); return lines; }
      const i = lines.findIndex(hasCursor);
      const ghosted = i === -1 ? undefined : ghostLines(lines[i]!, text, w, (s) => target.theme.fg("dim", s));
      if (ghosted === undefined) { observe("ghost", false, "no cursor"); return lines; }
      resume(owner, "ghost");
      const out = lines.slice();
      out.splice(i, 1, ...ghosted);
      observe("ghost", true, "included in component output");
      observed?.("ghost");
      return out;
    };
    editor.render = wrapper;
    patch.wrapper = wrapper;
    patched = patch;
    record("patch-install", "ghost");
    tui.requestRender();
    return true;
  };

  const reset = (reason: string) => {
    record("reset", reason);
    hide(reason);
    generation++;
    vetting?.controller.abort();
    vetting = undefined;
    pending = undefined;
    outcome = undefined;
    settled = false;
    explicitTakenThisTurn = false;
    lastTag = "none yet";
    vetState = "not run";
    vetProvenance = undefined;
  };

  const show = (text: string) => {
    if (!ui) {
      if (!rpcUi) return;
      offered = text;
      shown = text;
      suspended = false;
      record("show", explicit ? "explicit (portable)" : "automatic or external (portable)");
      publishOffer({ text, kind: suggestionKind(text) });
      return;
    }
    const editor = mainFocused();
    if (editor) bindEditorChanges(editor);
    offered = text;
    publishOffer({ text, kind: suggestionKind(text) });
    if (ui.getEditorText() !== "") { concealDraft(); return; }
    unpatch("show replacement");
    ui.setWidget(WIDGET_KEY, undefined);
    const owner = explicit;
    const observed = owner ? (surface: Surface) => acknowledgeExplicit(owner, surface) : undefined;
    shown = text;
    suspended = false;
    record("show", explicit ? "explicit" : "automatic or external");
    const hint = `${keyLabel(config.acceptKeys[0] ?? "tab")} to accept`;
    if (ghost(ui, observed)) return;
    ui.setWidget(
      WIDGET_KEY,
      (_tui, theme) => ({
        render: (width: number) => {
          if (owner && !renderExplicit(owner, "widget")) return [];
          if (ui?.getEditorText() !== "") {
            scheduleVisibility();
            observe("widget", false, "editor contains a draft");
            return [];
          }
          if (!suspended && shown !== text) {
            observe("widget", false, "not shown");
            return [];
          }
          const [first = "", ...rest] = text.split("\n");
          const line = truncateToWidth(`${theme.fg("dim", `→ ${first}`)}  ${theme.fg("muted", hint)}`, width);
          if (line.length > 0) resume(owner, "widget");
          observe("widget", line.length > 0, line.length > 0 ? "included in component output" : "empty output");
          if (line.length > 0) observed?.("widget");
          return line.length > 0 ? [line, ...rest.map(part => truncateToWidth(theme.fg("dim", `  ${part}`), width))] : [line];
        },
        invalidate: () => {},
      }),
      { placement: "belowEditor" },
    );
  };

  // Keep terminal eligibility ahead of its shell probe; both tools share these guards.
  const explicitBlocker = (kind: OfferKind, signal: AbortSignal | undefined, ctx: ExtensionContext): string | undefined => {
    if (!active()) return "next-prompt is disabled";
    if (ctx.mode === "rpc" && ctx.hasUI && rpcUi) {
      if (signal?.aborted) return "tool aborted";
      return undefined;
    }
    if (ctx.mode !== "tui" || !ctx.hasUI || !ui || !terminal) return `terminal UI is not attached (${uiState})`;
    if (!mainFocused()) {
      if (explicit) {
        if (canSuspend()) suspend();
        else hide("main editor lost focus");
      }
      return `main editor is not focused (${focusState()})`;
    }
    if (signal?.aborted) return "tool aborted";
    return undefined;
  };

  const offerExplicit = async (kind: OfferKind, text: string, signal: AbortSignal | undefined, ctx: ExtensionContext): Promise<OfferDetails> => {
    const failDetails = (reason: string): OfferDetails => ({ ...blocked(reason), kind });
    if (config.maxChars > 0 && text.length > config.maxChars) return failDetails(kind === "terminal"
      ? "command exceeds maxChars; shell commands are never truncated" : "prompt exceeds maxChars; prompts are never truncated");
    const reason = explicitBlocker(kind, signal, ctx);
    if (reason) return failDetails(reason);
    if (offerSource !== undefined) return failDetails("another extension owns the current offer");
    if (!ui && rpcUi) {
      if (explicit) {
        if (explicit.kind !== kind || explicit.text !== text) return failDetails("a different explicit offer is outstanding");
        if (explicit.acknowledged && shown === text) return displayed(explicit);
      }
      visibilityToken = undefined;
      automaticOffer = undefined;
      const offer: ExplicitOffer = { id: ++generation, kind, text, surface: "portable", acknowledged: true, queued: false };
      explicit = offer;
      beforeSettlement = undefined;
      afterSettlement = undefined;
      record("create", kind);
      show(text);
      return displayed(offer);
    }
    if (explicit) {
      if (explicit.kind !== kind || explicit.text !== text) return failDetails("a different explicit offer is outstanding");
      if (ui?.getEditorText() !== "") { concealDraft(); return queued(explicit); }
      if (explicit.acknowledged && shown === text) return displayed(explicit);
      if (explicit.queued) return queued(explicit);
      return failDetails("identical explicit offer is still awaiting render acknowledgement");
    }
    visibilityToken = undefined;
    automaticOffer = undefined;
    const offer: ExplicitOffer = { id: ++generation, kind, text, acknowledged: false, queued: false };
    explicit = offer;
    beforeSettlement = undefined;
    afterSettlement = undefined;
    record("create", kind);
    if (ui?.getEditorText() !== "") {
      show(text);
      return queued(offer);
    }
    return new Promise<OfferDetails>((resolve) => {
      let finished = false;
      const finish = (value: OfferDetails) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        offer.finish = undefined;
        resolve({ ...value, kind });
      };
      const fail = (reason: string) => {
        if (explicit === offer) hide(reason);
        else finish(failDetails(reason));
      };
      const abort = () => fail("tool aborted");
      const timer = setTimeout(() => fail("no render acknowledgement within one second"), 1_000);
      offer.finish = finish;
      signal?.addEventListener("abort", abort, { once: true });
      show(text);
    });
  };

  const offerGuidelines = (kind: OfferKind) => [
    kind === "terminal"
      ? `Use offer_terminal for interactive shell handoffs with the complete raw shell command (no !i prefix), as your last action before ending your turn. ${LAYOUT_GUIDELINE}`
      : "Use offer_prompt for requested prompt or Pi slash command handoffs with the complete exact text, including when asked to put it in the prompt. Shell handoffs use offer_terminal.",
    `Only offer_${kind} status displayed permits claiming a visible offer, and only in the same turn: the user's next message clears it. ${OFFER_ETIQUETTE}`,
    "If blocked, name the blocker and print the complete proposed text as a fallback without claiming it is in the editor. Never include secrets.",
  ];

  pi.registerTool({
    name: "offer_prompt",
    label: "Offer prompt",
    exposure: "model-only",
    description: "Offer an editable prompt or Pi slash command, never submit it. Returns queued behind an existing draft; otherwise waits up to one second for render acknowledgement and returns displayed or a concrete blocker.",
    promptGuidelines: offerGuidelines("prompt"),
    // It only fills an editable suggestion; the user decides whether to submit it. Read-only workflows (tool-gate chat and plan) allow it.
    annotations: { readOnlyHint: true, destructiveHint: false },
    parameters: Type.Object({ text: Type.String({ minLength: 1 }) }),
    async execute(_id, { text }, signal, _update, ctx) {
      let reason: string | undefined;
      if (!text.trim()) reason = "prompt is empty";
      else if (text !== text.trim()) reason = "prompt has leading or trailing whitespace";
      else if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(text)) reason = "prompt contains control characters or line breaks";
      else if (text.startsWith("!")) reason = "Shell-prefixed input is not supported here; use offer_terminal for an interactive shell handoff";
      const details: OfferDetails = reason ? { ...blocked(reason), kind: "prompt" } : await offerExplicit("prompt", text, signal, ctx);
      lastExplicit = details.status === "displayed" ? `prompt displayed (${details.surface})`
        : details.status === "queued" ? "prompt queued behind draft" : `prompt: ${details.reason}`;
      return {
        content: [{ type: "text" as const, text: details.status === "displayed"
          ? `Displayed editable suggestion: ${details.text}\nThe user can accept it; do not explain how. Nothing was submitted.`
          : details.status === "queued"
            ? `Queued editable suggestion: ${details.text}\nThe user's draft is unchanged; the suggestion appears once the editor is empty. Do not explain how to accept it. Nothing was submitted.`
            : `Prompt suggestion blocked: ${details.reason}` }],
        details,
        ...(details.status === "blocked" ? { isError: true } : {}),
      };
    },
  });

  pi.registerTool({
    name: "offer_terminal",
    label: "Offer terminal command",
    exposure: "model-only",
    description: "Offer an editable !i suggestion, never execute it. Returns queued behind an existing draft; otherwise waits up to one second for render acknowledgement and returns displayed or a concrete blocker.",
    promptGuidelines: offerGuidelines("terminal"),
    // It only fills an editable suggestion; the user decides whether to submit it. Read-only workflows (tool-gate chat and plan) allow it.
    annotations: { readOnlyHint: true, destructiveHint: false },
    parameters: Type.Object({ command: Type.String({ minLength: 1 }) }),
    async execute(_id, { command }, signal, _update, ctx) {
      const result = (details: OfferDetails) => {
        details = { ...details, kind: "terminal" };
        lastExplicit = details.status === "displayed" ? `terminal displayed (${details.surface})`
          : details.status === "queued" ? "terminal queued behind draft" : `terminal: ${details.reason}`;
        return {
          content: [{ type: "text" as const, text: details.status === "displayed"
            ? `Displayed editable suggestion: ${details.text}\nThe user can accept and run it; do not explain how. Nothing was executed.`
            : details.status === "queued"
              ? `Queued editable suggestion: ${details.text}\nThe user's draft is unchanged; the suggestion appears once the editor is empty. Do not explain how to accept it. Nothing was executed.`
              : `Terminal suggestion blocked: ${details.reason}` }],
          details,
          ...(details.status === "blocked" ? { isError: true } : {}),
        };
      };
      if (!command.trim()) return result(blocked("command is empty"));
      if (command !== command.trim()) return result(blocked("leading or trailing whitespace cannot be preserved by Pi's shell submission; command was not offered"));
      // Line breaks are allowed: a long command is laid out over several lines (continuations, script lines).
      if (/[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(command)) return result(blocked("command contains control characters other than line breaks"));
      if (/\\[ \t]+\n/u.test(command)) return result(blocked("a backslash followed by spaces before a line break does not continue the line; remove the trailing spaces"));
      if (/^!!?i(?:\s|$)/u.test(command.trimStart())) return result(blocked("provide the raw command without !i or !!i prefix"));
      const text = `!i ${command}`;
      if (config.maxChars > 0 && text.length > config.maxChars) return result(blocked("command exceeds maxChars; shell commands are never truncated"));
      const reason = explicitBlocker("terminal", signal, ctx);
      if (reason) return result(blocked(reason));
      // A PiFi-hosted session has no terminal shell here: the client copies the command for the user's own.
      if (!ui && rpcUi) return result(await offerExplicit("terminal", text, signal, ctx));
      let shell: { available?: boolean; layout?: string; source?: string; reason?: string; shape?: unknown; rendererMode?: string } | undefined;
      pi.events.emit("interactive-shell:inspect", { reply: (info: typeof shell) => { shell = info; } });
      if (!shell) return result(blocked("interactive-shell support is missing"));
      if (!shell.available || shell.layout !== "inline") return result(blocked(`interactive-shell unavailable: ${JSON.stringify(shell)}`));
      return result(await offerExplicit("terminal", text, signal, ctx));
    },
  });

  /** Put the suggestion on screen into the empty editor. Nothing is submitted. */
  const accept = (target: ExtensionUIContext, text: string) => {
    const shellSuggestion = explicit ? explicit.kind === "terminal" : offerSource === undefined;
    if (explicit) explicitTakenThisTurn = true;
    hide("accepted");
    target.setEditorText(text);
    if (shellSuggestion && text.startsWith("!i ")) pi.events.emit("interactive-shell:suggestion-accepted", { text });
    // The owned editor offers an optional local insertion hook; no submission occurs.
    const editor = mainFocused() as (Renderable & { [key: symbol]: unknown }) | undefined;
    const insert = editor?.[Symbol.for("pi-plugins.editor-insert.v1")];
    if (typeof insert === "function") insert.call(editor);
  };

  /**
   * Input from a PiFi button rather than a key: it names one offer, so whatever `acceptKeys` are,
   * and wherever the focus or the offer has gone since the press, it does that one thing once or
   * nothing. It never reaches the editor or a dialog.
   */
  const onHandoff = (data: string): { consume?: boolean; data?: string } => {
    const refuse = (why: string) => {
      ui?.notify(`next-prompt: ${why} Nothing was entered.`, "warning");
      return { consume: true };
    };
    if (!ui || !handoff || (data !== handoff.accept && data !== handoff.submit)) return refuse("that command is no longer offered.");
    if (!mainFocused()) return refuse("the prompt editor is not focused.");
    const { text } = handoff;
    if (handoff.accept) {
      if (shown !== text || ui.getEditorText() !== "" || (explicit && !explicit.acknowledged)) return refuse("the command is not on screen in an empty editor.");
      accept(ui, text);
      // What the editor made of it (it turns tabs into spaces) is what will be submitted.
      const entered = ui.getEditorText();
      publishHandoff(entered ? { version: 1, text: entered, submit: handoffInput() } : undefined);
      return { consume: true };
    }
    if (ui.getEditorText() !== text) return refuse("the command in the editor changed.");
    if (!getKeybindings().matches("\r", "tui.input.submit")) return refuse("Enter does not submit here; use your own submit key.");
    publishHandoff(undefined);
    return { data: "\r" };
  };

  const onKey = (data: string): { consume?: boolean; data?: string } | undefined => {
    syncSystem1();
    const focused = mainFocused();
    if (focused) bindEditorChanges(focused);
    if (explicit) {
      if (ui?.getEditorText() !== "") concealDraft();
      else if (!mainFocused()) {
        if (canSuspend()) suspend();
        else hide("main editor lost focus");
      }
    }
    if (HANDOFF_INPUT.test(data)) return onHandoff(data);
    if (offered === undefined || !ui || isKeyRelease(data) || !mainFocused()) return undefined;
    if (matchesKey(data, "tab")) {
      const navigation = { handled: false, phase: "active" };
      pi.events.emit("activity:prompt-tab", navigation);
      if (navigation.handled) return { consume: true };
    }
    const accepts = config.acceptKeys.some((key) => matchesKey(data, key as KeyId));
    if (accepts && explicit && !explicit.acknowledged) return undefined;
    if (accepts && shown !== undefined && ui.getEditorText() === "") {
      accept(ui, shown);
      publishHandoff(undefined);
      return { consume: true };
    }
    // Once the key has reached the editor: hide while it holds text, show again once it is empty.
    const mine = generation;
    setTimeout(() => {
      if (mine !== generation || offered === undefined || !ui || !mainFocused()) return;
      reconcileVisibility();
    }, 0);
    return undefined;
  };

  // Synchronous optional integration: select-nav can accept the offer before
  // handing Tab to task panels, independent of terminal-listener load order.
  pi.events.on("prompt:accept-next", (data) => {
    const request = data as { handled?: boolean } | undefined;
    if (request && !request.handled) request.handled = onKey("\t")?.consume === true;
  });

  // Optional pi-stash integration: Ctrl+S on an empty main editor with nothing stashed
  // takes the suggestion on screen into the stash, as if it were the draft.
  pi.events.on("prompt:take-next", (data) => {
    syncSystem1();
    const request = data as { text?: string } | undefined;
    if (!request || request.text !== undefined || shown === undefined || !ui) return;
    if (ui.getEditorText() !== "" || !mainFocused() || (explicit && !explicit.acknowledged)) return;
    request.text = shown;
    if (explicit) explicitTakenThisTurn = true;
    hide("taken into stash");
  });

  const attach = (ctx: ExtensionContext) => {
    releaseEditorChanges();
    unsubscribe?.();
    unsubscribe = undefined;
    rpcUi = ctx.mode === "rpc" && ctx.hasUI;
    uiState = rpcUi ? "RPC UI (portable)" : ctx.mode !== "tui" ? `not terminal UI (${ctx.mode})` : !ctx.hasUI ? "no UI" : "terminal UI";
    ui = ctx.mode === "tui" && ctx.hasUI ? ctx.ui : undefined;
    terminal = ui ? grabTui(ui) : undefined;
    if (ui && typeof (terminal as (TUI & { getFocusedComponent?(): unknown }) | undefined)?.getFocusedComponent !== "function") {
      uiState = "focus inspection unavailable";
      ui.notify("next-prompt: focus inspection unavailable; suggestions disabled for this UI", "warning");
      ui = undefined;
      terminal = undefined;
    }
    const focused = (terminal as (TUI & { getFocusedComponent?(): unknown }) | undefined)?.getFocusedComponent?.() as Renderable | undefined;
    mainEditor = focused && typeof focused.getText === "function" && focused[SURFACE] !== "embedded" ? focused : undefined;
    if (ui) {
      unsubscribe = ui.onTerminalInput(onKey);
      if (mainEditor) bindEditorChanges(mainEditor);
      const target = ui;
      queueMicrotask(() => {
        if (ui !== target) return;
        const editor = mainFocused();
        if (editor) bindEditorChanges(editor);
      });
    }
  };

  pi.on("session_start", (event, ctx) => {
    config = loadConfig("next-prompt", DEFAULT_CONFIG, ctx.cwd);
    busy = false;
    trace.length = 0;
    traceSnapshot = undefined;
    beforeSettlement = undefined;
    afterSettlement = undefined;
    adoptPublishedOffer(ctx);
    reset("session_start");
    withdrawn = undefined;
    attach(ctx);
    const carry = carryStore[RELOAD_CARRY];
    delete carryStore[RELOAD_CARRY];
    if ((event as { reason?: string } | undefined)?.reason !== "reload" || !carry) return;
    if (carry.session !== sessionKey(ctx) || Date.now() - carry.at > 60_000) return;
    if (!active() || !ui) {
      withdrawn = { kind: carry.kind, reason: "reload" };
      return;
    }
    // A reload between turns must not silently drop the handoff the model just announced.
    settled = true;
    outcome = "completed";
    explicit = { id: ++generation, kind: carry.kind, text: carry.text, acknowledged: carry.acknowledged, queued: !carry.acknowledged };
    lastExplicit = `${carry.kind} restored after reload`;
    record("create", "restored after reload");
    show(carry.text);
  });

  pi.on("session_shutdown", (event, ctx) => {
    delete carryStore[RELOAD_CARRY];
    if ((event as { reason?: string } | undefined)?.reason === "reload" && explicit && !busy && (explicit.acknowledged || explicit.queued)) {
      carryStore[RELOAD_CARRY] = { session: sessionKey(ctx), kind: explicit.kind, text: explicit.text, acknowledged: explicit.acknowledged, at: Date.now() };
    }
    reset("session_shutdown");
    releaseEditorChanges();
    unsubscribe?.();
    unsubscribe = undefined;
    ui = undefined;
    rpcUi = false;
    publishedOfferKey = "";
    uiState = "session shut down";
    mainEditor = undefined;
    terminal = undefined;
  });

  pi.on("session_tree", (_event, ctx) => {
    adoptPublishedOffer(ctx);
    reset("session_tree");
  });
  pi.on("model_select", () => reset("model_select"));
  pi.on("session_compact", () => reset("session_compact"));
  pi.on("input", () => {
    reset("input");
    return undefined;
  });
  // Bang submissions bypass the ordinary input event. Never leave an old offer behind.
  pi.on("user_bash", () => { reset("user_bash"); return undefined; });
  // A user_bash interceptor may stop propagation before our handler (any load order).
  pi.events.on("prompt:clear", () => reset("prompt:clear"));

  pi.on("before_agent_start", (event, ctx) => {
    config = loadConfig("next-prompt", DEFAULT_CONFIG, ctx.cwd);
    if ("prompt" in event) userPrompt = event.prompt;
    // Only interactive sessions get the instruction: print mode and subagents have nowhere to show it.
    instruction = !active() ? "not injected (disabled)" : !(ui || rpcUi) ? `not injected (${uiState})` : "injected";
    if (instruction !== "injected") return undefined;
    let interactive = false;
    if (ui) pi.events.emit("interactive-shell:probe", { reply: () => { interactive = true; } });
    event.systemPromptOptions.sections[SECTION] = INSTRUCTION + PROMPT_OFFER_INSTRUCTION + (interactive ? INTERACTIVE_INSTRUCTION : "") + (!ui && rpcUi ? RPC_TERMINAL_INSTRUCTION : "");
    // A hidden message, not a system prompt change, so the prompt cache survives.
    const gone = withdrawn;
    withdrawn = undefined;
    return gone ? { message: { customType: "next-prompt:withdrawn", content: withdrawnNotice(gone.kind, gone.reason), display: false } } : undefined;
  });

  pi.on("agent_start", () => {
    busy = true;
    reset("agent_start");
  });

  // Optional bus integration: another extension offers a next prompt while Pi is idle
  // (pi-marimo when a Lens selection appears), or withdraws its own offer (text undefined).
  // The model's own suggestion is never replaced, and nothing is ever sent.
  pi.events.on("prompt:offer", (data) => {
    const request = data as { source?: unknown; text?: unknown } | undefined;
    const source = typeof request?.source === "string" ? request.source : undefined;
    if (!source) return;
    const text = typeof request?.text === "string" ? request.text.replace(/\s+/g, " ").trim().slice(0, config.maxChars > 0 ? config.maxChars : undefined) : "";
    if (!text) {
      if (offerSource === source) hide("external withdrawal");
      return;
    }
    if (!active() || !(ui || rpcUi) || busy) return;
    if (offered !== undefined && offerSource === undefined) return;
    visibilityToken = undefined;
    generation++;
    record("create", "external");
    automaticOffer = undefined;
    show(text);
    offerSource = source;
  });

  pi.on("message_end", (event) => {
    const message = event.message as { role?: string; content?: unknown };
    if (message.role !== "assistant") return undefined;
    const { suggestion, replacement } = processAssistant(message, config.maxChars);
    lastTag = suggestion ? "valid tag" : replacement ? "invalid tag (empty or over maxChars)" : "no tag emitted (model omission/abstention)";
    // The latest assistant message decides: a tag before a tool call is superseded by the final answer.
    pending = suggestion
      ? { suggestion, userPrompt, assistantTail: messageText((replacement ?? message).content) }
      : undefined;
    return replacement ? { message: replacement as typeof event.message } : undefined;
  });

  pi.on("agent_before_settle", (event) => {
    outcome = event.outcome;
    record("before-settlement", ["completed", "failed", "aborted", "error"].includes(outcome) ? outcome : "other");
    return undefined;
  });

  pi.on("agent_settled", async (_event, ctx) => {
    settled = true;
    busy = false;
    record("settlement", outcome === "completed" ? "completed" : "not completed");
    if (patched && patched.editor.render !== patched.wrapper) record("patch-replaced", "render wrapper replaced");
    const candidate = pending;
    pending = undefined;
    if (explicit) {
      if (outcome !== "completed") hide(outcome === "failed" ? "turn failed" : outcome === "aborted" ? "turn aborted" : outcome === "error" ? "turn error" : "turn not completed");
      else if (ui) {
        const reason = renderBlocker();
        if (reason === "editor contains a draft") concealDraft();
        else if (reason === "main editor lost focus" && canSuspend()) suspend();
        else if (reason) hide(reason);
      }
      return;
    }
    // Consuming an explicit offer already chose this run's handoff, even if the editor is empty again.
    if (explicitTakenThisTurn) return;
    if (!candidate || outcome !== "completed" || !active() || !(ui || rpcUi)) return;
    const mine = ++generation;
    const request = { generation: mine, key: resolveSystem1Target(config.jev).key, controller: new AbortController() };
    vetting?.controller.abort();
    vetting = request;
    vetState = "pending";
    vetProvenance = undefined;
    const verdict = await vet(ctx.modelRegistry, config.jev, candidate, request.controller.signal);
    if (mine !== generation || vetting !== request || !(ui || rpcUi)) return;
    syncSystem1();
    if (mine !== generation || vetting !== request) return;
    vetting = undefined;
    vetProvenance = verdict.provenance;
    vetState = !verdict.show ? "vetoed" : verdict.reason === "judge off" ? "disabled (shown)"
      : verdict.reason.startsWith("judge unavailable") ? "unavailable (shown)"
      : verdict.reason.startsWith("judge gave no answer") ? "no answer (shown)" : "approved";
    if (!verdict.show) return;
    record("create", "automatic");
    // A draft in the editor: keep the suggestion on offer, out of sight, so it appears once the
    // editor is empty again (the draft stashed with pi-stash's Ctrl+S, or deleted).
    offerSource = undefined;
    automaticOffer = { generation: mine, key: request.key };
    show(candidate.suggestion);
  });

  // Read-only copies also let the unit harness inspect scalar diagnostics without a JSON command.
  const diagnostics = (): Diagnostics => ({
    state: snapshot(),
    before: beforeSettlement ? { ...beforeSettlement } : null,
    after: afterSettlement ? { ...afterSettlement } : null,
    trace: trace.map(event => ({ ...event })),
    enabled: active(), ui: uiState,
    offer: suspended ? "suspended" : shown ? patched ? "ghost text" : "fallback widget" : offered ? "concealed" : "none",
    explicit: explicit ? `${explicit.kind} #${explicit.id} ${explicit.acknowledged ? "rendered" : explicit.queued ? "queued; awaiting render" : "awaiting render"}` : "",
    lastExplicit: lastExplicit.startsWith("terminal: interactive-shell unavailable:") ? "terminal: interactive-shell unavailable (see tool result)" : lastExplicit,
    instruction, tag: lastTag, vet: vetState, outcome,
    ...(vetProvenance ? { provenance: structuredClone(vetProvenance) } : {}),
    ready: active() && shown !== undefined && !!mainFocused() && ui?.getEditorText() === "" && (!explicit || explicit.acknowledged),
  });
  const notifyDiagnostics = (lines: string[], ctx: ExtensionContext) =>
    // Pi's notification reserves a column on both sides of its text content.
    ctx.ui.notify(wrapDiagnostics(lines, Math.max(1, (terminal?.terminal?.columns ?? 80) - 2)), "info");

  pi.registerCommand("next-prompt", {
    description: "next-prompt: status, trace [page], on, or off (this session)",
    getArgumentCompletions: (prefix: string) =>
      ["status", "trace", "trace 1", "on", "off"].filter((o) => o.startsWith(prefix)).map((o) => ({ value: o, label: o })),
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === "on" || arg === "off") {
        sessionOn = arg === "on";
        if (!sessionOn) reset("command off");
        ctx.ui.notify(`next-prompt ${arg} for this session`, "info");
        return;
      }
      if (arg === "trace" || arg.startsWith("trace ")) {
        const match = /^trace(?: ([1-9]\d*))?$/.exec(arg);
        if (!match) {
          ctx.ui.notify("Usage: /next-prompt trace [positive integer page]", "warning");
          return;
        }
        if (arg === "trace" || !traceSnapshot) traceSnapshot = diagnostics();
        const page = Number(match[1] ?? 1);
        const pages = Math.max(1, Math.ceil(traceSnapshot.trace.length / 4));
        if (!Number.isSafeInteger(page) || page > pages) {
          ctx.ui.notify(`Trace page out of range: 1–${pages}`, "warning");
          return;
        }
        notifyDiagnostics(traceLines(traceSnapshot, page), ctx);
        return;
      }
      if (arg && arg !== "status") {
        ctx.ui.notify("Usage: /next-prompt [status|trace [page]|on|off]", "warning");
        return;
      }
      notifyDiagnostics(statusLines(diagnostics()), ctx);
    },
  });
  return diagnostics;
}

function keyLabel(key: string) {
  return key
    .split("+")
    .map((part) => (part.length === 1 ? part : part[0]!.toUpperCase() + part.slice(1)))
    .join("+");
}
