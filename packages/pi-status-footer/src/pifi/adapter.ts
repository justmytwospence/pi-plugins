/**
 * PiFi adapter for @justmytwospence/pi-status-footer. Self-contained: the host loads this
 * file with Node's native type stripping, so it uses erasable TypeScript only and imports nothing
 * but types from its contract copy (`contract.ts`, erased on load).
 *
 * - Subscription usage (contract v2): translates the plugin's `subscription-usage` status into a
 *   `composer.tracker` pill with a facts detail popover. Pre-v2 hosts keep the readable status
 *   string in the generic Status panel.
 * - `plugin.state.v1`: the plugin also publishes the same data as structured state
 *   (`pifi.state.v1`); rendering prefers it and falls back to the parsed status text.
 */

import type { AdapterContext as HostContext, AdapterFeature, UIRow } from "./contract.ts";

export type AdapterContext = Pick<HostContext, "state" | "features"> &
  Partial<Pick<HostContext, "setContribution">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const STATUS_KEY = "subscription-usage";
export const TRACKER_ID = "subscription-usage";
const STATE_KEY = "usageStatus";
const PLUGIN_STATE_KEY = "plugin";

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

/** "4d 14h", "3h 20m" or "12m" for a span in milliseconds ("soon" under a minute). */
export function untilText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "soon";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The same view-model `parseUsageStatus` yields, built from the plugin's structured `usageState`. */
export function usageFromState(value: unknown, now: number): ParsedUsageStatus | undefined {
  if (!isRecord(value) || typeof value.provider !== "string" || value.provider === "" || !Array.isArray(value.windows)) {
    return undefined;
  }
  const segments: UsageSegment[] = [];
  const compactParts: string[] = [];
  let maxUsedPct = 0;
  let errorState = false;
  for (const w of value.windows) {
    if (!isRecord(w) || typeof w.label !== "string" || w.label === "" || !finite(w.usedPct)) return undefined;
    if (w.resetAt !== undefined && !finite(w.resetAt)) return undefined;
    const pct = Math.min(100, Math.max(0, Math.round(w.usedPct)));
    const reset = w.resetAt !== undefined ? `resets in ${untilText(w.resetAt - now)}` : undefined;
    maxUsedPct = Math.max(maxUsedPct, pct);
    segments.push({ label: w.label, value: reset ? `${pct}% used (${reset})` : `${pct}% used`, usedPct: pct, ...(reset ? { reset } : {}) });
    compactParts.push(`${w.label} ${pct}%`);
  }
  const extra = value.extra;
  if (extra !== undefined) {
    if (!isRecord(extra) || typeof extra.enabled !== "boolean") return undefined;
    if (extra.enabled) {
      let text: string | undefined;
      if (extra.capReached === true) {
        text = "capped";
        errorState = true;
      } else if (finite(extra.used) && finite(extra.limit)) text = `$${extra.used.toFixed(0)}/$${extra.limit.toFixed(0)}`;
      else if (finite(extra.used)) text = `$${extra.used.toFixed(0)}`;
      if (text) {
        segments.push({ label: "Extra usage", value: text });
        if (compactParts.length === 0) compactParts.push(`extra ${text}`);
      }
    }
  }
  if (value.limitReached === true) {
    errorState = true;
    segments.push({ label: "Status", value: "limit reached" });
    if (compactParts.length === 0) compactParts.push("limit reached");
  }
  if (segments.length === 0) return undefined;
  const status: "ok" | "attention" | "error" =
    errorState || maxUsedPct >= 90 ? "error" : maxUsedPct >= 70 ? "attention" : "ok";
  return { provider: value.provider, segments, summary: compactParts.join(" · ").slice(0, 24), maxUsedPct, status };
}

export function renderUsage(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return;
  const raw = ctx.state.get<string>(STATE_KEY);
  const parsed =
    usageFromState(ctx.state.get(PLUGIN_STATE_KEY), Date.now()) ?? (typeof raw === "string" ? parseUsageStatus(raw) : undefined);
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
    // Telemetry sits late in PiFi's row above the composer (lower shows first).
    order: 60,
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

  onPluginState(key: string, value: unknown, ctx: AdapterContext): void {
    if (key !== STATUS_KEY) return;
    // Malformed state is ignored; a cleared key (undefined) clears.
    if (value === undefined) ctx.state.delete(PLUGIN_STATE_KEY);
    else if (usageFromState(value, Date.now())) ctx.state.set(PLUGIN_STATE_KEY, value);
    else return;
    renderUsage(ctx);
  },
};
