/**
 * PiFi adapter for @justmytwospence/pi-reload-all. Self-contained: the host loads this file
 * with Node's native type stripping, so it uses erasable TypeScript only and imports nothing but
 * the types of its contract copy (`contract.ts`, erased on load).
 *
 * - Reload (contract v2): the `reload-all` status ("reload pending", "reload pending: typing")
 *   becomes a Reload tracker saying what the reload waits for. It is read-only, like the
 *   terminal's chip. Older hosts keep the generic chip.
 */

import type { AdapterContext as HostContext, AdapterFeature, UINode } from "./contract.ts";

export type AdapterContext = Pick<HostContext, "state" | "features"> &
  Partial<Pick<HostContext, "setContribution">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const STATUS_KEY = "reload-all";
export const TRACKER_ID = "reload";
const STATE_KEY = "reload";
const ANSI = /\x1b\[[0-9;]*m/g;

export interface ReloadStatus {
  reason?: string;
}

/** "reload pending" or "reload pending: <reason>" (src/index.ts). */
export function parseReloadStatus(text: string): ReloadStatus | undefined {
  const m = /^reload pending(?:: (.+))?$/s.exec(text.replace(ANSI, "").trim());
  if (!m) return undefined;
  return m[1] ? { reason: m[1].trim() } : {};
}

export function renderReload(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return;
  const reload = ctx.state.get<ReloadStatus>(STATE_KEY);
  if (!reload) {
    ctx.setContribution(TRACKER_ID, null);
    return;
  }
  const intro = "A reload was requested. Pi reloads its extensions as soon as nothing is in progress.";
  const children: UINode[] = [{ t: "text", text: intro }];
  if (reload.reason) {
    children.push(
      supports(ctx, "ui.nodes.v2")
        ? { t: "facts", items: [{ label: "Waiting for", value: reload.reason }] }
        : { t: "table", columns: ["Field", "Value"], rows: [["Waiting for", reload.reason]] },
    );
  }
  ctx.setContribution(TRACKER_ID, {
    placement: "composer.tracker",
    title: "Reload",
    node: { t: "section", children },
    mobileFallback: reload.reason ? `${intro}\nWaiting for: ${reload.reason}` : intro,
    tracker: {
      status: "attention",
      ...(reload.reason ? { step: reload.reason.slice(0, 160) } : {}),
      // The chip already says what it waits for.
      ...(supports(ctx, "adapter.ui.v3") ? { detail: false as const } : {}),
    },
    order: -20,
  });
}

export default {
  onRestore: renderReload,

  onStatus(key: string, text: string | undefined, ctx: AdapterContext): boolean {
    if (key !== STATUS_KEY || !ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return false;
    const parsed = text ? parseReloadStatus(text) : undefined;
    if (parsed) ctx.state.set(STATE_KEY, parsed);
    else ctx.state.delete(STATE_KEY);
    renderReload(ctx);
    return parsed !== undefined || !text;
  },
};
