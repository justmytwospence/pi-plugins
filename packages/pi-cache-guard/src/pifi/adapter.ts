/**
 * PiFi adapter for @justmytwospence/pi-cache-guard. Self-contained: the host loads this file
 * with Node's native type stripping, so it uses erasable TypeScript only and imports nothing but
 * the types of its contract copy (`contract.ts`, erased on load).
 *
 * - Cache (contract v2): the `cache-guard` status ("cache 59:59", "cache cold", ...) and the
 *   `lean-context` status become one Cache tracker. Its detail view says what the state means; on
 *   `adapter.commands.v1` "Show details" runs `/cache-guard status`, as the terminal's cache chip
 *   does. Older hosts keep the generic chips.
 * - `plugin.state.v1`: the plugin also publishes structured state (`pifi.state.v1`, keys
 *   `cache-guard` and `lean-context`); rendering prefers it and falls back to the parsed status.
 */

import type {
  AdapterContext as HostContext,
  AdapterFeature,
  UINode,
} from "./contract.ts";

/** What the adapter uses of its context; `setContribution` and `runCommand` are missing on older hosts. */
export type AdapterContext = Pick<HostContext, "state" | "features"> &
  Partial<Pick<HostContext, "setContribution" | "runCommand">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const CACHE_KEY = "cache-guard";
export const LEAN_KEY = "lean-context";
export const TRACKER_ID = "cache";
const ANSI = /\x1b\[[0-9;]*m/g;

export type CacheState =
  | { state: "warm"; left: string; estimated: boolean }
  | { state: "cold" | "idle" | "model" | "broken" };

/** The producer's `statusText` (src/index.ts) and the alarm's "cache broken". */
export function parseCacheStatus(text: string): CacheState | undefined {
  const t = text.replace(ANSI, "").trim();
  const warm = /^cache (~)?(\d+:\d{2}|\d+h\d{2}m)$/.exec(t);
  if (warm) return { state: "warm", left: warm[2]!, estimated: warm[1] === "~" };
  if (t === "cache cold") return { state: "cold" };
  if (t === "cache cold?") return { state: "idle" };
  if (t === "cache cold (model)") return { state: "model" };
  if (t === "cache broken") return { state: "broken" };
  return undefined;
}

/** The producer's `trimStatus` (src/context.ts): "lean: −12k tok". */
export function parseLeanStatus(text: string): string | undefined {
  const m = /^lean: −(\d+)k tok$/.exec(text.replace(ANSI, "").trim());
  return m ? `${m[1]}k tokens` : undefined;
}

/** The producer's `formatClock` (src/core.ts): "4:05" under an hour, "1h05m" above. */
function clock(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The `cache-guard` structured state, as the plugin's `publish()` emits it. */
export interface CachePluginState {
  state: "warm" | "cold" | "broken";
  expiresAt?: number;
  likely?: boolean;
  cold?: { kind: string };
}

/** The structured cache state when it is well formed, else undefined (never throws). */
export function parseCacheState(value: unknown): CachePluginState | undefined {
  if (!isRecord(value)) return undefined;
  const { state, expiresAt, likely, cold } = value;
  if (state !== "warm" && state !== "cold" && state !== "broken") return undefined;
  if (state === "warm" && !finite(expiresAt)) return undefined;
  if (expiresAt !== undefined && !finite(expiresAt)) return undefined;
  if (cold !== undefined && !(isRecord(cold) && typeof cold.kind === "string")) return undefined;
  return {
    state,
    ...(finite(expiresAt) ? { expiresAt } : {}),
    ...(likely === true ? { likely: true } : {}),
    ...(isRecord(cold) ? { cold: { kind: cold.kind as string } } : {}),
  };
}

/** The structured lean state's tokens saved, else undefined. */
export function parseLeanState(value: unknown): number | undefined {
  if (!isRecord(value) || !finite(value.savedTokens) || value.savedTokens <= 0) return undefined;
  return value.savedTokens;
}

/** The view the renderer draws: structured state wins over the parsed status. */
function cacheView(ctx: AdapterContext, now: number): CacheState | undefined {
  const plugin = parseCacheState(ctx.state.get("plugin"));
  if (plugin) {
    if (plugin.state === "warm") return { state: "warm", left: clock(plugin.expiresAt! - now), estimated: plugin.likely === true };
    if (plugin.state === "broken") return { state: "broken" };
    return { state: plugin.cold?.kind === "idle" ? "idle" : plugin.cold?.kind === "model" ? "model" : "cold" };
  }
  return ctx.state.get<CacheState>("cache");
}

function leanView(ctx: AdapterContext): string | undefined {
  const tokens = parseLeanState(ctx.state.get("pluginLean"));
  return tokens !== undefined ? `${Math.round(tokens / 1000)}k tokens` : ctx.state.get<string>("lean");
}

const STATE_TEXT: Record<Exclude<CacheState["state"], "warm">, string> = {
  cold: "Cold: the next request writes the cache again",
  idle: "Probably cold: idle past the cache lifetime",
  model: "Cold: the model changed",
  broken: "Broken: requests keep missing the cache",
};
const COUNT: Record<Exclude<CacheState["state"], "warm">, string> = {
  cold: "cold",
  idle: "cold?",
  model: "cold",
  broken: "broken",
};

export function renderCache(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return;
  const cache = cacheView(ctx, Date.now());
  const lean = leanView(ctx);
  if (!cache && !lean) {
    ctx.setContribution(TRACKER_ID, null);
    return;
  }
  const facts: { label: string; value: string }[] = [];
  if (cache) {
    facts.push({
      label: "State",
      value:
        cache.state === "warm"
          ? `Warm, ${cache.estimated ? "about " : ""}${cache.left} left`
          : STATE_TEXT[cache.state],
    });
  }
  if (lean) facts.push({ label: "Context trimmed", value: `${lean} saved` });
  const v2 = supports(ctx, "ui.nodes.v2");
  const interactive = supports(ctx, "adapter.commands.v1") && typeof ctx.runCommand === "function";
  const children: UINode[] = [
    v2
      ? { t: "facts", items: facts }
      : { t: "table", columns: ["Field", "Value"], rows: facts.map((f) => [f.label, f.value]) },
  ];
  if (interactive) children.push({ t: "actions", actions: [{ id: "cache:status", label: "Show details" }] });
  const count = cache
    ? cache.state === "warm"
      ? `${cache.estimated ? "~" : ""}${cache.left}`
      : COUNT[cache.state]
    : "lean";
  const status = !cache ? "idle" : cache.state === "warm" ? "ok" : cache.state === "broken" ? "error" : "attention";
  ctx.setContribution(TRACKER_ID, {
    placement: "composer.tracker",
    title: "Cache",
    node: { t: "section", children },
    mobileFallback: facts.map((f) => `${f.label}: ${f.value}`).join("\n"),
    tracker: {
      count,
      status,
      ...(supports(ctx, "composer.footer.v1") ? { role: "metric" as const } : {}),
      // The state is all there is to say: the chip opens nothing but "Show details".
      ...(supports(ctx, "adapter.ui.v3") && !interactive ? { detail: false as const } : {}),
    },
    order: cacheOrder(cache, ctx, Date.now()),
  });
}

/** Seconds a warm cache has left: from the structured state, else the status clock. */
function secondsLeft(cache: Extract<CacheState, { state: "warm" }>, ctx: AdapterContext, now: number): number {
  const plugin = parseCacheState(ctx.state.get("plugin"));
  if (plugin?.state === "warm" && plugin.expiresAt !== undefined) return Math.max(0, (plugin.expiresAt - now) / 1000);
  const m = /^(\d+):(\d{2})$/.exec(cache.left);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const h = /^(\d+)h(\d{2})m$/.exec(cache.left);
  return h ? Number(h[1]) * 3600 + Number(h[2]) * 60 : Number.POSITIVE_INFINITY;
}

/** The last stretch of a warm cache, in which its chip climbs PiFi's row. */
export const CLIMB_SECONDS = 120;
/** Its place at rest, and at the front when the cache is about to go or is broken. */
export const CACHE_ORDER = { rest: 80, first: -100 } as const;

/**
 * Its place in PiFi's row above the composer (lower shows first; a phone shows the first few):
 * last with the other telemetry, climbing steadily over a warm cache's last two minutes to the
 * very front as it is about to expire, and at the front while requests keep missing it. Once cold
 * there is nothing left to save, so it drops back.
 */
export function cacheOrder(cache: CacheState | undefined, ctx: AdapterContext, now: number): number {
  if (cache?.state === "broken") return CACHE_ORDER.first;
  if (cache?.state !== "warm") return CACHE_ORDER.rest;
  const left = secondsLeft(cache, ctx, now);
  if (left >= CLIMB_SECONDS) return CACHE_ORDER.rest;
  const span = CACHE_ORDER.rest - CACHE_ORDER.first;
  return Math.round(CACHE_ORDER.first + (span * left) / CLIMB_SECONDS);
}

export default {
  onRestore: renderCache,

  onStatus(key: string, text: string | undefined, ctx: AdapterContext): boolean {
    if ((key !== CACHE_KEY && key !== LEAN_KEY) || !ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) {
      return false;
    }
    const stateKey = key === CACHE_KEY ? "cache" : "lean";
    const parsed = text ? (key === CACHE_KEY ? parseCacheStatus(text) : parseLeanStatus(text)) : undefined;
    if (parsed) ctx.state.set(stateKey, parsed);
    else ctx.state.delete(stateKey);
    renderCache(ctx);
    // Cleared text is ours to clear; text we cannot read stays on the generic chip.
    return parsed !== undefined || !text;
  },

  onPluginState(key: string, value: unknown, ctx: AdapterContext): void {
    if (key !== CACHE_KEY && key !== LEAN_KEY) return;
    const stateKey = key === CACHE_KEY ? "plugin" : "pluginLean";
    const valid = key === CACHE_KEY ? parseCacheState(value) : parseLeanState(value);
    // Malformed state is ignored; a cleared key (undefined) clears.
    if (value !== undefined && valid === undefined) return;
    if (valid !== undefined) ctx.state.set(stateKey, value);
    else ctx.state.delete(stateKey);
    renderCache(ctx);
  },

  onAction(actionId: string, _payload: unknown, ctx: AdapterContext): void {
    if (actionId !== "cache:status" || typeof ctx.runCommand !== "function") return;
    ctx.runCommand("/cache-guard status");
  },
};
