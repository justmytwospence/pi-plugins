/**
 * PiFi adapter for @justmytwospence/pi-stash. Self-contained: the host loads this file with
 * Node's native type stripping, so it uses erasable TypeScript only and imports nothing but the
 * types of its contract copy (`contract.ts`, erased on load).
 *
 * - Stash (contract v2): the stashed prompts the plugin records in its `pi-stash.state` entries
 *   become a Stash tracker. On hosts with `adapter.ui.v3` and `adapter.commands.v1`, Load puts a
 *   prompt into PiFi's composer and takes it out of the stash (`/stash drop`), and "Stash draft" in
 *   the composer's + menu puts the draft back (`/stash push`). The stash lives in the terminal
 *   editor, so a session without one has nothing to show and the commands only warn.
 * - Older hosts keep the generic chip.
 */

import type { AdapterContext as HostContext, AdapterFeature, UINode, UIRow } from "./contract.ts";

export type AdapterContext = Pick<HostContext, "state" | "features"> &
  Partial<Pick<HostContext, "setContribution" | "runCommand">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const STASH_ENTRY = "pi-stash.state";
export const STATUS_KEY = "prompt-stash";
export const TRACKER_ID = "stash";
export const DRAFT_ID = "stash-draft";
export const SHORTCUT_ID = "stash-key";
const PROMPTS_KEY = "prompts";
const SEEN_KEY = "seen";
/** The plugin's structured state (`pifi.state.v1`), kept apart from what the entries said. */
const PLUGIN_KEY = "plugin";
/** A draft travels as a JSON string in one slash command, which is limited to 16,000 characters. */
const MAX_DRAFT = 15_000;

/** The stashed texts, oldest first, from a `pi-stash.state` entry (v1 or v2); undefined if unreadable. */
export function parseStashEntry(data: unknown): string[] | undefined {
  const d = data as { version?: unknown; prompt?: unknown; prompts?: unknown } | null | undefined;
  if (!d || typeof d !== "object") return undefined;
  const textOf = (x: unknown): string | undefined => {
    const t = (x as { text?: unknown } | null)?.text;
    return typeof t === "string" && t.length > 0 ? t : undefined;
  };
  if (d.version === 1) {
    if (d.prompt === null) return [];
    const t = textOf(d.prompt);
    return t === undefined ? undefined : [t];
  }
  if (d.version === 2 && Array.isArray(d.prompts)) {
    const texts = d.prompts.map(textOf);
    return texts.every((t): t is string => t !== undefined) ? texts : undefined;
  }
  return undefined;
}

/** The stashed texts, oldest first, from the plugin's `pifi.state.v1` value; undefined if malformed. */
export function parsePluginPrompts(value: unknown): string[] | undefined {
  const prompts = (value as { prompts?: unknown } | null | undefined)?.prompts;
  if (!Array.isArray(prompts)) return undefined;
  const texts = prompts.map((p) => (p as { text?: unknown } | null)?.text);
  return texts.every((t): t is string => typeof t === "string" && t.length > 0) ? texts : undefined;
}

const firstLine = (text: string): string => {
  const line = text.split("\n").find((l) => l.trim() !== "") ?? text;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

export function renderStash(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return;
  const fromPlugin = ctx.state.get<string[]>(PLUGIN_KEY);
  const prompts = fromPlugin ?? ctx.state.get<string[]>(PROMPTS_KEY) ?? [];
  const seen = fromPlugin !== undefined || ctx.state.get<boolean>(SEEN_KEY) === true;
  const v3 =
    supports(ctx, "adapter.ui.v3") && supports(ctx, "adapter.commands.v1") && typeof ctx.runCommand === "function";

  ctx.setContribution(
    DRAFT_ID,
    seen && v3 && supports(ctx, "ui.nodes.v2")
      ? {
          placement: "composer.action",
          title: "Stash draft",
          node: { t: "actions", actions: [{ id: "push", label: "Stash draft", takeDraft: true }] },
          mobileFallback: "Stash the draft",
        }
      : null,
  );

  ctx.setContribution(
    SHORTCUT_ID,
    seen && v3 && supports(ctx, "adapter.ui.v4") && supports(ctx, "ui.nodes.v2")
      ? {
          placement: "keyboard.shortcut",
          title: "Stash draft",
          node: { t: "actions", actions: [{ id: "push", label: "Stash draft", takeDraft: true }] },
          mobileFallback: "Stash the draft",
          keys: "ctrl+s",
        }
      : null,
  );

  if (prompts.length === 0) {
    ctx.setContribution(TRACKER_ID, null);
    return;
  }
  // Newest first, as Ctrl+S pops them; "1" is the newest.
  const newest = [...prompts].reverse();
  const rows: UIRow[] = newest.map((text, i) => {
    const lines = text.split("\n").length;
    return {
      title: firstLine(text),
      ...(lines > 1 ? { meta: `${lines} lines` } : {}),
      ...(v3 ? { actions: [{ id: `load:${i + 1}`, label: "Load", tone: "primary" as const, insert: text }] } : {}),
    };
  });
  const node: UINode = supports(ctx, "ui.nodes.v2")
    ? {
        t: "section",
        children: [
          { t: "rows", rows },
          ...(v3
            ? [{ t: "text" as const, text: "Loading a prompt takes it out of the stash.", tone: "muted" as const }]
            : []),
        ],
      }
    : { t: "table", columns: ["Stashed prompt"], rows: newest.map((t) => [firstLine(t)]) };
  ctx.setContribution(TRACKER_ID, {
    placement: "composer.tracker",
    title: "Stash",
    node,
    mobileFallback: newest.map((t) => firstLine(t)).join("\n").slice(0, 2000),
    tracker: {
      ...(prompts.length > 1 ? { count: String(prompts.length) } : {}),
      status: "idle",
      ...(supports(ctx, "composer.footer.v1") ? { role: "control" as const } : {}),
    },
    // After the work trackers in PiFi's row above the composer: rarely needed, and in the + menu too.
    order: 30,
  });
}

export default {
  onRestore: renderStash,

  onEntry(entry: { customType?: string; data?: unknown }, ctx: AdapterContext): void {
    if (entry.customType !== STASH_ENTRY) return;
    const prompts = parseStashEntry(entry.data);
    if (!prompts) return;
    ctx.state.set(PROMPTS_KEY, prompts);
    ctx.state.set(SEEN_KEY, true);
    renderStash(ctx);
  },

  /** `plugin.state.v1`: the stash as the plugin holds it; a malformed value is ignored. */
  onPluginState(key: string, value: unknown, ctx: AdapterContext): void {
    if (key !== STATUS_KEY) return;
    if (value === undefined) ctx.state.delete(PLUGIN_KEY);
    else {
      const prompts = parsePluginPrompts(value);
      if (!prompts) return;
      ctx.state.set(PLUGIN_KEY, prompts);
    }
    renderStash(ctx);
  },

  onStatus(key: string, text: string | undefined, ctx: AdapterContext): boolean {
    if (key !== STATUS_KEY || !ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return false;
    // The terminal's status only says that something is stashed; the entries say what. Until one
    // has arrived (a stash made before this session was attached) the generic chip says it.
    ctx.state.set(SEEN_KEY, true);
    renderStash(ctx);
    return text === undefined || (ctx.state.get<string[]>(PLUGIN_KEY) ?? ctx.state.get<string[]>(PROMPTS_KEY) ?? []).length > 0;
  },

  onAction(actionId: string, payload: unknown, ctx: AdapterContext): { message: string; tone: "success" | "info" | "error" } | void {
    if (typeof ctx.runCommand !== "function") return;
    const load = /^load:(\d{1,2})$/.exec(actionId);
    if (load) {
      ctx.runCommand(`/stash drop ${Number(load[1])}`);
      return { message: "Loaded into the prompt", tone: "info" };
    }
    if (actionId === "push") {
      const draft = (payload as { draft?: unknown } | null | undefined)?.draft;
      if (typeof draft !== "string" || draft.trim().length === 0) return { message: "The draft is empty", tone: "info" };
      if (draft.length > MAX_DRAFT) return { message: "The draft is too long to stash", tone: "error" };
      ctx.runCommand(`/stash push ${JSON.stringify(draft)}`);
      return { message: "Draft stashed", tone: "success" };
    }
  },
};
