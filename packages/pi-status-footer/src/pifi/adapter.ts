/**
 * PiFi adapter for @justmytwospence/pi-status-footer. Self-contained: the host loads this
 * file with Node's native type stripping, so it uses erasable TypeScript only and imports nothing
 * but types from its contract copy (`contract.ts`, erased on load).
 *
 * - Subscription usage (contract v2): translates the plugin's `subscription-usage` status into a
 *   `composer.tracker` pill with a facts detail popover. Pre-v2 hosts keep the readable status
 *   string in the generic Status panel.
 */

import type { AdapterContext as HostContext, AdapterFeature, UIRow } from "./contract.ts";

export type AdapterContext = Pick<HostContext, "state" | "features"> &
  Partial<Pick<HostContext, "setContribution">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const STATUS_KEY = "subscription-usage";
export const TRACKER_ID = "subscription-usage";
const STATE_KEY = "usageStatus";

export interface UsageSegment {
  label: string;
  value: string;
  usedPct?: number;
  /** When the window resets, as the plugin words it ("resets 4d 14h"). */
  reset?: string;
}

export interface ParsedUsageStatus {
  provider: string;
  segments: UsageSegment[];
  summary: string;
  maxUsedPct: number;
  status: "ok" | "attention" | "error";
}

export function parseUsageStatus(text: string): ParsedUsageStatus | undefined {
  const parts = text
    .split(" · ")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return undefined;
  const provider = parts[0]!;
  const segments: UsageSegment[] = [];
  const compactParts: string[] = [];
  let maxUsedPct = 0;
  let errorState = false;

  for (const raw of parts.slice(1)) {
    const usedMatch = /^(.+?)\s+(\d{1,3})%(?:\s+\((.+)\))?$/.exec(raw);
    if (usedMatch) {
      const label = usedMatch[1]!.trim();
      const pct = Math.min(100, Math.max(0, Number(usedMatch[2])));
      const suffix = usedMatch[3]?.trim();
      maxUsedPct = Math.max(maxUsedPct, pct);
      segments.push({
        label,
        value: suffix ? `${pct}% used (${suffix})` : `${pct}% used`,
        usedPct: pct,
        ...(suffix ? { reset: suffix } : {}),
      });
      compactParts.push(`${label} ${pct}%`);
      continue;
    }
    if (/limit reached|expired|capped|rejected/i.test(raw)) {
      errorState = true;
    }
    const extraMatch = /^extra\s+(.+)$/i.exec(raw);
    if (extraMatch) {
      segments.push({ label: "Extra usage", value: extraMatch[1]! });
      if (compactParts.length === 0) compactParts.push(raw);
      continue;
    }
    segments.push({ label: "Status", value: raw });
    if (compactParts.length === 0) compactParts.push(raw);
  }

  if (segments.length === 0) return undefined;
  const status: "ok" | "attention" | "error" =
    errorState || maxUsedPct >= 90 ? "error" : maxUsedPct >= 70 ? "attention" : "ok";
  const summary = compactParts.join(" · ").slice(0, 24);
  return { provider, segments, summary, maxUsedPct, status };
}

export function renderUsage(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return;
  const raw = ctx.state.get<string>(STATE_KEY);
  const parsed = typeof raw === "string" ? parseUsageStatus(raw) : undefined;
  if (!parsed) {
    ctx.setContribution(TRACKER_ID, null);
    return;
  }
  const facts = parsed.segments.map((s) => ({ label: s.label, value: s.value }));
  const rows: UIRow[] = parsed.segments.map((s) => {
    const title = s.label[0]!.toUpperCase() + s.label.slice(1);
    if (s.usedPct === undefined) {
      return {
        title,
        status: s.value,
        ...(/limit reached|expired|capped|rejected/i.test(s.value) ? { tone: "danger" as const } : {}),
      };
    }
    return {
      title,
      status: `${s.usedPct}% used`,
      tone: s.usedPct >= 90 ? "danger" : s.usedPct >= 70 ? "warning" : "muted",
      ...(s.reset ? { meta: s.reset } : {}),
    };
  });
  ctx.setContribution(TRACKER_ID, {
    placement: "composer.tracker",
    title: parsed.provider.slice(0, 24),
    node: supports(ctx, "ui.nodes.v2")
      ? { t: "rows", rows }
      : { t: "table", columns: ["Limit", "Usage"], rows: facts.map((f) => [f.label, f.value]) },
    mobileFallback: facts.map((f) => `${f.label}: ${f.value}`).join("\n"),
    tracker: {
      count: parsed.summary || undefined,
      status: parsed.status,
      ...(supports(ctx, "composer.footer.v1") ? { role: "metric" as const } : {}),
    },
    order: 20,
  });
}

export default {
  onRestore: renderUsage,

  onStatus(key: string, text: string | undefined, ctx: AdapterContext): boolean {
    if (key !== STATUS_KEY || !ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) {
      return false;
    }
    if (text && parseUsageStatus(text)) {
      ctx.state.set(STATE_KEY, text);
    } else {
      ctx.state.delete(STATE_KEY);
    }
    renderUsage(ctx);
    return true;
  },
};
