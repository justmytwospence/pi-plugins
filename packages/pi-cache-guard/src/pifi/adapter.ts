/**
 * PiFi adapter for @justmytwospence/pi-cache-guard. Self-contained: the host loads this file
 * with Node's native type stripping, so it uses erasable TypeScript only and imports nothing but
 * the types of its contract copy (`contract.ts`, erased on load).
 *
 * - Cache (contract v2): the `cache-guard` status ("cache 59:59", "cache cold", ...) and the
 *   `lean-context` status become one Cache tracker. Its detail view says what the state means; on
 *   `adapter.commands.v1` "Show details" runs `/cache-guard status`, as the terminal's cache chip
 *   does. Older hosts keep the generic chips.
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
  const cache = ctx.state.get<CacheState>("cache");
  const lean = ctx.state.get<string>("lean");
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
    order: 30,
  });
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

  onAction(actionId: string, _payload: unknown, ctx: AdapterContext): void {
    if (actionId !== "cache:status" || typeof ctx.runCommand !== "function") return;
    ctx.runCommand("/cache-guard status");
  },
};
