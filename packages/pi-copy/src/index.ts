// pi-copy: `/yank` (and ctrl+shift+x) opens a picker of things to copy from the session: whole
// messages and the pieces inside them, found in code. Jev, through Pi's own classifier models,
// ranks what you most likely want to copy now and filters out prose that is only explanation.
// `/copy-mode` (copy-mode/) is a vim-style copy mode over the transcript, and mouse selections in
// Pi's fullscreen transcript copy wrapped lines whole (fullscreen-selection.ts). `/paste-unwrap`
// undoes line breaks another program's copy left in a paste, with a preview (unwrap.ts).
// Pi's built-in `/copy` (last reply) and the ctrl+x key are left as they are: the interactive editor
// handles `/copy` before extension commands, so this command cannot replace it.
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { whileBlocked } from "./herdr.ts";
import { type JevConfig, askJev } from "./jev.ts";
import { SYSTEM1_CHANGED, getSystem1RoutingKey, installSystem1Notifications, provenanceOf, resolveSystem1Target } from "./system1.js";
import { Picker, type PickerModel, matchSegments } from "./picker.ts";
import { remotePresent } from "./pifi-present.ts";
import { pickRemotely } from "./remote.ts";
import { DEFAULT_RANK, type Judged, type RankSettings, chronological, piecesToJudge, rankQuestions, rankState, readJudgments, suggested } from "./rank.ts";
import { type Segment, extractSegments, preview, segmentKey } from "./segments.ts";
import { clip, messageText } from "./transcript.ts";
import { copyModeSource } from "./copy-mode/pieces.ts";
import { type Snapshot, snapshotSession, snapshotTranscript } from "./copy-mode/snapshot.ts";
import { CopyModeView } from "./copy-mode/view.ts";
import { installSelection } from "./fullscreen-selection.ts";
import { UNWRAP_MODES, type UnwrapMode, unwrapPaste } from "./unwrap.ts";
import { collectUserWords } from "./transcript-index.ts";

/** Event other extensions (pi-vim's `/` and `?`) emit to open copy mode; `handled` is set when it opens. */
export const COPY_MODE_OPEN = "copy-mode:open";
/** ui.custom options for a view that covers the screen. */
const FULL_SCREEN = { overlay: true, overlayOptions: { anchor: "top-left" as const, width: "100%" as const, maxHeight: "100%" as const } };

/** Control characters a paste must not carry into the prompt; line breaks and tabs are fine. */
const UNSUPPORTED = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

export interface CopyConfig extends Record<string, unknown> {
  jev: JevConfig;
  rank: RankSettings;
  /** User turns the picker covers. */
  maxTurns: number;
  shortcut: string;
  /** Opens copy mode (vim-style search and yank over the whole transcript). */
  copyModeShortcut: string;
  /** Join wrapped rows in Pi's own fullscreen mouse selection. */
  nativeSelection: boolean;
}

export const DEFAULT_CONFIG: CopyConfig = {
  jev: { enabled: true, provider: "typesafe", model: "jev-latest", timeoutMs: 5_000 },
  rank: DEFAULT_RANK,
  maxTurns: 30,
  shortcut: "ctrl+shift+x",
  copyModeShortcut: "alt+s",
  nativeSelection: true,
};

/** Add text after whatever is already drafted; nothing is submitted. */
function appendDraft(ctx: ExtensionContext, text: string): void {
  const draft = ctx.ui.getEditorText();
  ctx.ui.setEditorText(draft ? `${draft}${/\s$/.test(draft) ? "" : " "}${text}` : text);
}

export default function piCopy(pi: ExtensionAPI) {
  installSystem1Notifications(pi);
  // Cache partitions use the chain and actual configured target, not a reported model version.
  const cache = new Map<string, Map<string, Judged>>();
  let cacheSelection: string | undefined;
  let config: CopyConfig = DEFAULT_CONFIG;
  const rankings = new Set<() => void>();
  const invalidateRankings = () => {
    cache.clear();
    for (const invalidate of rankings) invalidate();
  };
  const syncTarget = () => {
    const key = resolveSystem1Target(config.jev).key;
    if (key !== cacheSelection) {
      cacheSelection = key;
      invalidateRankings();
    }
    return key;
  };
  pi.events.on(SYSTEM1_CHANGED, () => { syncTarget(); });

  /** `command` marks /yank, the only route a PiFi client has; the shortcut stays in the terminal. */
  const open = async (ctx: ExtensionContext, command = false) => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("/yank needs the interactive terminal UI.", "warning");
      return;
    }
    config = loadConfig("copy", DEFAULT_CONFIG, ctx.cwd);
    const selectionKey = syncTarget();
    const settings = config;
    let judgments = cache.get(getSystem1RoutingKey(ctx.modelRegistry, settings.jev)) ?? new Map<string, Judged>();
    const branch = ctx.sessionManager.getBranch();
    const segments = extractSegments(branch, config.maxTurns);
    if (!segments.length) {
      ctx.ui.notify("Nothing to copy yet.", "info");
      return;
    }
    const lastTurn = Math.max(...segments.map((s) => s.turn));
    let valid = true;
    let open = true;
    const model = (ranking: PickerModel["ranking"]): PickerModel => ({
      suggested: suggested(segments, valid ? judgments : undefined, settings.rank),
      all: chronological(segments),
      ranking,
      lastTurn,
    });

    const pending = piecesToJudge(segments, settings.rank).filter((s) => !judgments.has(segmentKey(s)));
    const controller = new AbortController();
    let picker: Picker | undefined;
    const invalidate = () => {
      valid = false;
      controller.abort();
      if (open) picker?.update(model("unavailable"));
    };
    rankings.add(invalidate);
    const isCurrent = () => {
      syncTarget();
      // Health/routing may change while this chain is still producing a valid fallback answer.
      return open && valid && resolveSystem1Target(settings.jev).key === selectionKey;
    };
    let state: PickerModel["ranking"] = pending.length ? "pending" : judgments.size ? "done" : "unavailable";
    const ranking: Promise<PickerModel["ranking"]> = pending.length
      ? askJev(ctx.modelRegistry, settings.jev, rankState(pending, recentUserMessages(branch), settings.rank), rankQuestions(pending), controller.signal).then((outcome) => {
          if (!isCurrent() || !outcome.ok || outcome.selectionKey !== selectionKey) return "unavailable";
          const winnerKey = JSON.stringify([selectionKey, outcome.targetKey]);
          judgments = cache.get(winnerKey) ?? new Map<string, Judged>();
          for (const [key, value] of readJudgments(pending, outcome.answers)) judgments.set(key, value);
          cache.set(winnerKey, judgments);
          pi.appendEntry("copy:decision", { ...provenanceOf(outcome), pieces: pending.length, latencyMs: outcome.latencyMs, inputTokens: outcome.usage?.input, usage: outcome.usage });
          return "done";
        })
      : Promise.resolve(state);
    void ranking.then((next) => {
      if (!isCurrent()) return;
      state = next;
      picker?.update(model(state));
    });

    let chosen: Segment | undefined;
    const present = command ? remotePresent(pi) : undefined;
    const remote = new AbortController();
    // A piece a client adds to the draft; the client copies with its own clipboard.
    let added: string | undefined;
    try {
      chosen = await whileBlocked(pi.events, "Yank picker", () =>
        ctx.ui.custom<Segment | undefined>((tui, theme, keybindings, done) => {
          let closed = false;
          const close = (segment: Segment | undefined) => {
            if (closed) return;
            closed = true;
            remote.abort("terminal");
            done(segment);
          };
          picker = new Picker(model(valid ? state : "unavailable"), theme as never, () => tui.requestRender(), close, keybindings, () => { syncTarget(); });
          if (present) {
            void pickRemotely(present, {
              id: "yank",
              title: "Copy from this session",
              placeholder: "Blank lists everything",
              lists: [
                { value: "suggested", label: "Suggested", pieces: () => model(state).suggested },
                { value: "all", label: "All, newest first", pieces: () => model(state).all },
              ],
              match: matchSegments,
              label: (segment) => `${segment.kind} · ${preview(segment)}`,
            }, remote.signal).then((text) => {
              if (remote.signal.aborted || closed) return;
              added = text;
              close(undefined);
            }, () => { /* the terminal picker stays in charge */ });
          }
          return picker;
        }),
      );
    } finally {
      open = false;
      remote.abort("terminal");
      controller.abort();
      rankings.delete(invalidate);
    }
    if (added !== undefined) {
      appendDraft(ctx, added);
      return;
    }
    if (!chosen) return;
    try {
      await copyToClipboard(chosen.text);
      const lines = chosen.text.split("\n").length;
      ctx.ui.notify(`Copied ${chosen.kind === "code" && chosen.lang ? `${chosen.lang} code` : chosen.kind} (${lines} line${lines === 1 ? "" : "s"}, ${chosen.text.length} chars)`, "info");
    } catch (error) {
      ctx.ui.notify(`Copy failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  let current: ExtensionContext | undefined;
  let copyModeOpen = false;
  let releaseSelection: (() => void) | undefined;

  /**
   * Copy mode over the whole transcript; `search` opens it with the search line active and
   * `command` marks /copy-mode, the only route a PiFi client has.
   */
  const openCopyMode = async (ctx: ExtensionContext, search?: "forward" | "backward", command = false) => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("Copy mode needs the interactive terminal UI.", "warning");
      return;
    }
    if (copyModeOpen) return;
    copyModeOpen = true;
    let snap: Snapshot | undefined;
    const present = command ? remotePresent(pi) : undefined;
    const remote = new AbortController();
    let added: string | undefined;
    try {
      const result = await ctx.ui.custom<{ row: number } | undefined>((tui, theme, _keys, done) => {
        let closed = false;
        const close = (r?: { row: number }) => {
          if (closed) return;
          closed = true;
          remote.abort("terminal");
          done(r);
        };
        const width = (tui as { terminal?: { columns?: number } }).terminal?.columns ?? 80;
        snap = snapshotTranscript(tui, width, { userWords: collectUserWords(pi.events) }) ?? snapshotSession(ctx.sessionManager.getBranch(), width);
        const captured = snap;
        if (present) {
          void pickRemotely(present, copyModeSource(() => captured), remote.signal).then((text) => {
            if (remote.signal.aborted || closed) return;
            added = text;
            close();
          }, () => { /* the terminal view stays in charge */ });
        }
        return new CopyModeView(snap, theme as never, () => (tui as { terminal?: { rows?: number } }).terminal?.rows ?? 24, {
          copy: (text) => copyToClipboard(text),
          insert: (text) => appendDraft(ctx, text),
          done: close,
          requestRender: () => tui.requestRender(),
        }, { search });
      }, FULL_SCREEN as never);
      if (added !== undefined) appendDraft(ctx, added);
      else if (result && snap?.scrollTo) snap.scrollTo(result.row);
    } finally {
      remote.abort("terminal");
      copyModeOpen = false;
    }
  };

  // pi-vim's idle Normal-mode `/` and `?` (or any extension) can open copy mode through the bus.
  pi.events?.on(COPY_MODE_OPEN, (data) => {
    const request = data as { direction?: "forward" | "backward"; handled?: boolean } | undefined;
    if (!current || current.mode !== "tui" || copyModeOpen) return;
    if (request) request.handled = true;
    void openCopyMode(current, request?.direction);
  });

  pi.registerCommand("copy-mode", {
    description: "Vim-style copy mode over the whole transcript: / search, n/N, v/y yank, f hints, [[ ]] jumps",
    handler: async (args, ctx) => {
      const arg = args.trim();
      await openCopyMode(ctx, arg === "/" ? "forward" : arg === "?" ? "backward" : undefined, true);
    },
  });

  // One paste repair at a time; a session change abandons the one that is open.
  let pasteSession = 0;
  let pasteOpen = false;
  const abandonPaste = () => { pasteSession++; pasteOpen = false; };

  /** Take a paste, show it unwrapped for editing, and insert what the user accepts. */
  const pasteUnwrapped = async (ctx: ExtensionContext, mode: UnwrapMode) => {
    if (pasteOpen) return;
    pasteOpen = true;
    const session = pasteSession;
    const live = () => session === pasteSession;
    const clean = (text: string) => {
      if (!UNSUPPORTED.test(text)) return true;
      ctx.ui.notify("Paste contains unsupported control characters.", "warning");
      return false;
    };
    try {
      const draft = ctx.ui.getEditorText();
      const pasted = (await ctx.ui.editor("Paste text · Enter previews · Esc cancels"))?.replace(/\r\n?/g, "\n");
      if (!live() || !pasted?.trim() || !clean(pasted)) return;
      const accepted = (await ctx.ui.editor(`Preview: ${mode} · Enter inserts · Esc cancels`, unwrapPaste(pasted, mode)))?.replace(/\r\n?/g, "\n");
      if (!live() || !accepted?.trim() || !clean(accepted)) return;
      if (ctx.ui.getEditorText() !== draft) {
        ctx.ui.notify("Draft changed; paste not inserted.", "warning");
        return;
      }
      ctx.ui.pasteToEditor(accepted);
    } catch {
      if (live()) ctx.ui.notify("Paste preview unavailable.", "warning");
    } finally {
      if (live()) pasteOpen = false;
    }
  };

  pi.registerCommand("paste-unwrap", {
    description: "Preview and insert a wrapped paste (prose, token, command)",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") { ctx.ui.notify("/paste-unwrap needs the interactive terminal UI.", "warning"); return; }
      const mode = (args.trim() || "prose") as UnwrapMode;
      if (!UNWRAP_MODES.includes(mode)) { ctx.ui.notify("Usage: /paste-unwrap [prose|token|command]", "warning"); return; }
      await pasteUnwrapped(ctx, mode);
    },
  });

  pi.on("session_shutdown", () => {
    abandonPaste();
    releaseSelection?.();
    releaseSelection = undefined;
    current = undefined;
    invalidateRankings();
  });

  pi.on("session_start", (_event, ctx) => {
    current = ctx;
    abandonPaste();
    config = loadConfig("copy", DEFAULT_CONFIG, ctx.cwd);
    invalidateRankings();
    cacheSelection = resolveSystem1Target(config.jev).key;
    releaseSelection?.();
    releaseSelection = ctx.mode === "tui" && config.nativeSelection ? installSelection(ctx.ui) : undefined;
  });

  pi.registerCommand("yank", {
    description: "Pick something from this session to copy: replies, code, commands, paths, URLs",
    handler: async (args, ctx) => {
      if (args.trim()) { ctx.ui.notify("Usage: /yank", "warning"); return; }
      await open(ctx, true);
    },
  });

  // Shortcuts are registered at load, from the global settings (a project file cannot change it).
  const shortcut = loadConfig("copy", DEFAULT_CONFIG, process.cwd()).shortcut;
  pi.registerShortcut(shortcut as never, {
    description: "Pick something from this session to copy (/yank)",
    handler: (ctx) => open(ctx),
  });
  const copyModeShortcut = loadConfig("copy", DEFAULT_CONFIG, process.cwd()).copyModeShortcut;
  if (copyModeShortcut) {
    pi.registerShortcut(copyModeShortcut as never, {
      description: "Copy mode: vim-style search and yank over the whole transcript (/copy-mode)",
      handler: (ctx) => openCopyMode(ctx),
    });
  }
}

function recentUserMessages(entries: readonly unknown[]): string[] {
  const out: string[] = [];
  for (let i = entries.length - 1; i >= 0 && out.length < 3; i--) {
    const entry = entries[i] as { type?: string; message?: { role?: string; content?: unknown } };
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const text = messageText(entry.message.content).trim();
    if (text) out.unshift(clip(text, 500));
  }
  return out;
}
