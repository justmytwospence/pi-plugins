/**
 * PiFi adapter for @justmytwospence/pi-sidebar. Self-contained: the host loads this file
 * with Node's native type stripping, so it uses erasable TypeScript only and imports nothing but
 * the types of its contract copy (`contract.ts`, erased on load).
 *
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

export function renderHeadsUp(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return;
  const note = ctx.state.get<HeadsUpStatus>(STATE_KEY);
  if (!note) {
    ctx.setContribution(TRACKER_ID, null);
    return;
  }
  const kind = note.kind[0]!.toUpperCase() + note.kind.slice(1);
  const more = note.count > 1 ? `${note.count} notes are waiting; this is the latest.` : undefined;
  const children: UINode[] = [
    supports(ctx, "ui.nodes.v2") ? { t: "badge", text: kind, tone: "warning" } : { t: "text", text: kind, tone: "warning" },
    { t: "text", text: note.text },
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
      step: note.kind.slice(0, 160),
    },
    order: 10,
  });
}

export default {
  onRestore: renderHeadsUp,

  onStatus(key: string, text: string | undefined, ctx: AdapterContext): boolean {
    if (key !== STATUS_KEY || !ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return false;
    const parsed = text ? parseHeadsUpStatus(text) : undefined;
    if (parsed) ctx.state.set(STATE_KEY, parsed);
    else ctx.state.delete(STATE_KEY);
    renderHeadsUp(ctx);
    return parsed !== undefined || !text;
  },
};
