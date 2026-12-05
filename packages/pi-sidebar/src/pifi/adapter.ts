/**
 * PiFi adapter for @justmytwospence/pi-sidebar. Self-contained: the host loads this file
 * with Node's native type stripping, so it uses erasable TypeScript only and imports nothing but
 * the types of its contract copy (`contract.ts`, erased on load).
 *
 * - Structured state (`plugin.state.v1`): when the plugin publishes `pifi.state.v1`, rendering prefers it
 *   over the parsed status text; the parser stays as the fallback for older hosts and plugins.
 * - Heads-up (contract v2): the `sidebar-headsup` status ("✦ heads up (2) · risk: ...") becomes a
 *   Heads-up tracker showing the latest note in full. It is read-only: the Sidebar itself is
 *   terminal-only. Older hosts keep the generic chip.
 */

import type { AdapterContext as HostContext, AdapterFeature, UINode } from "./contract.ts";

export type AdapterContext = Pick<HostContext, "state" | "features"> &
  Partial<Pick<HostContext, "setContribution">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const STATUS_KEY = "sidebar-headsup";
export const TRACKER_ID = "headsup";
const STATE_KEY = "headsup";
/** Where the plugin's structured state (`pifi.state.v1`) is kept; it wins over the parsed status text. */
const PLUGIN_KEY = "plugin";
const ANSI = /\x1b\[[0-9;]*m/g;

export interface HeadsUpStatus {
  count: number;
  kind: string;
  text: string;
}

/** The producer's `waitingStatus` (src/headsup/note.ts): "✦ heads up (2) · check this result: <text>". */
export function parseHeadsUpStatus(text: string): HeadsUpStatus | undefined {
  const m = /^\S*\s*heads up(?: \((\d+)\))? · ([^:]+): ([\s\S]*)$/.exec(text.replace(ANSI, "").trim());
  if (!m || !m[3]!.trim()) return undefined;
  return { count: m[1] ? Number(m[1]) : 1, kind: m[2]!.trim(), text: m[3]!.trim() };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The plugin's structured state ({ count, notes: [{ kind, kindLabel, text, detail }] }): the newest note
 * (the last), or undefined when malformed. Defensive: anything unexpected is ignored, never thrown.
 */
export function headsUpFromState(value: unknown): (HeadsUpStatus & { detail?: string }) | undefined {
  if (!isObject(value) || !Array.isArray(value.notes)) return undefined;
  const latest = value.notes.at(-1);
  if (!isObject(latest) || typeof latest.text !== "string" || !latest.text.trim()) return undefined;
  const kind = typeof latest.kindLabel === "string" && latest.kindLabel.trim()
    ? latest.kindLabel.trim()
    : typeof latest.kind === "string" && latest.kind.trim()
      ? latest.kind.trim()
      : undefined;
  if (!kind) return undefined;
  const count = typeof value.count === "number" && Number.isFinite(value.count) && value.count >= 1 ? Math.floor(value.count) : value.notes.length;
  const detail = typeof latest.detail === "string" && latest.detail.trim() ? latest.detail.trim() : undefined;
  return { count, kind, text: latest.text.trim(), ...(detail ? { detail } : {}) };
}

export function renderHeadsUp(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return;
  const note = headsUpFromState(ctx.state.get<unknown>(PLUGIN_KEY)) ?? ctx.state.get<HeadsUpStatus & { detail?: string }>(STATE_KEY);
  if (!note) {
    ctx.setContribution(TRACKER_ID, null);
    return;
  }
  const kind = note.kind[0]!.toUpperCase() + note.kind.slice(1);
  const more = note.count > 1 ? `${note.count} notes are waiting; this is the latest.` : undefined;
  const children: UINode[] = [
    supports(ctx, "ui.nodes.v2") ? { t: "badge", text: kind, tone: "warning" } : { t: "text", text: kind, tone: "warning" },
    { t: "text", text: note.text },
    ...(note.detail ? [{ t: "text" as const, text: note.detail, tone: "muted" as const }] : []),
    ...(more ? [{ t: "text" as const, text: more, tone: "muted" as const }] : []),
  ];
  ctx.setContribution(TRACKER_ID, {
    placement: "composer.tracker",
    title: "Heads-up",
    node: { t: "section", children },
    mobileFallback: `${kind}: ${note.text}${more ? `\n${more}` : ""}`.slice(0, 2000),
    tracker: {
      ...(note.count > 1 ? { count: String(note.count) } : {}),
      status: "attention",
    },
    order: -30, // first in PiFi's row above the composer: it only shows when something wants you
  });
}

export default {
  onRestore: renderHeadsUp,

  /** `plugin.state.v1`: the plugin's own structured notes; malformed values are ignored. */
  onPluginState(key: string, value: unknown, ctx: AdapterContext): void {
    if (key !== STATUS_KEY) return;
    try {
      if (value === undefined) ctx.state.delete(PLUGIN_KEY);
      else if (headsUpFromState(value)) ctx.state.set(PLUGIN_KEY, value);
      else return;
      renderHeadsUp(ctx);
    } catch {
      /* best effort */
    }
  },

  onStatus(key: string, text: string | undefined, ctx: AdapterContext): boolean {
    if (key !== STATUS_KEY || !ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return false;
    const parsed = text ? parseHeadsUpStatus(text) : undefined;
    if (parsed) ctx.state.set(STATE_KEY, parsed);
    else ctx.state.delete(STATE_KEY);
    renderHeadsUp(ctx);
    return parsed !== undefined || !text;
  },
};
