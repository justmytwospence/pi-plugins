/**
 * PiFi adapter for @justmytwospence/pi-pressure. Self-contained: the host loads this file
 * with Node's native type stripping, so it uses erasable TypeScript only and imports nothing but
 * the types of its contract copy (`contract.ts`, erased on load).
 *
 * - Pressure (contract v2): the `pressure` status ("pressure: cpu 91 ↑ hot · top node") becomes a
 *   Pressure tracker whose detail view lists each signal with its level and trend. It is
 *   read-only, like the terminal's row. Older hosts keep the generic chip.
 */

import type { AdapterContext as HostContext, AdapterFeature, Tone, UINode, UIRow } from "./contract.ts";

export type AdapterContext = Pick<HostContext, "state" | "features"> &
  Partial<Pick<HostContext, "setContribution">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const STATUS_KEY = "pressure";
export const TRACKER_ID = "pressure";
const STATE_KEY = "pressure";
const ANSI = /\x1b\[[0-9;]*m/g;

export interface PressureItem {
  label: string;
  value: string;
  level?: "ok" | "warn" | "hot";
  trend?: "up" | "down";
}

/** The producer's `formatStatus` (src/pressure.ts): "pressure: <signal> <value> [↑|↓] <level> · ... · top <name>". */
export function parsePressureStatus(text: string): PressureItem[] | undefined {
  const t = text.replace(ANSI, "").trim();
  if (!t.startsWith("pressure: ")) return undefined;
  const items: PressureItem[] = [];
  for (const raw of t.slice("pressure: ".length).split(" · ")) {
    const tokens = raw.trim().split(/\s+/).filter(Boolean);
    const label = tokens.shift();
    if (!label) continue;
    if (label === "top") {
      if (tokens.length) items.push({ label, value: tokens.join(" ") });
      continue;
    }
    const last = tokens.at(-1);
    const level = last === "ok" || last === "warn" || last === "hot" ? last : undefined;
    if (level) tokens.pop();
    const arrow = tokens.findIndex((x) => x === "↑" || x === "↓");
    const trend = arrow >= 0 ? (tokens[arrow] === "↑" ? "up" : "down") : undefined;
    if (arrow >= 0) tokens.splice(arrow, 1);
    items.push({
      label,
      value: tokens.join(" "),
      ...(level ? { level } : {}),
      ...(trend ? { trend } : {}),
    });
  }
  return items.length ? items : undefined;
}

const NAMES: Record<string, string> = {
  cpu: "CPU",
  load: "Load per core",
  mem: "Memory",
  thermal: "Thermal",
  "swap-in": "Swap-in",
  top: "Top process",
};
const TONE: Record<string, Tone> = { hot: "danger", warn: "warning" };

export function renderPressure(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return;
  const items = ctx.state.get<PressureItem[]>(STATE_KEY);
  if (!items?.length) {
    ctx.setContribution(TRACKER_ID, null);
    return;
  }
  const title = (i: PressureItem) => NAMES[i.label] ?? i.label;
  const rows: UIRow[] = items.map((i) => ({
    title: title(i),
    status: i.value || i.level || "ok",
    tone: (i.level && TONE[i.level]) || "muted",
    ...(i.trend ? { meta: i.trend === "up" ? "rising" : "falling" } : {}),
  }));
  const node: UINode = supports(ctx, "ui.nodes.v2")
    ? { t: "rows", rows }
    : {
        t: "table",
        columns: ["Signal", "Reading"],
        rows: items.map((i) => [title(i), [i.value, i.level].filter(Boolean).join(" ")]),
      };
  const lead = items.find((i) => i.label !== "top");
  const status = items.some((i) => i.level === "hot")
    ? "error"
    : items.some((i) => i.level === "warn")
      ? "attention"
      : "ok";
  ctx.setContribution(TRACKER_ID, {
    placement: "composer.tracker",
    title: "Pressure",
    node,
    mobileFallback: items.map((i) => `${title(i)}: ${[i.value, i.level].filter(Boolean).join(" ")}`).join("\n"),
    tracker: {
      ...(lead ? { count: `${lead.label} ${lead.value}`.trim().slice(0, 32) } : {}),
      status,
      ...(supports(ctx, "composer.footer.v1") ? { role: "metric" as const } : {}),
    },
    order: 40,
  });
}

export default {
  onRestore: renderPressure,

  onStatus(key: string, text: string | undefined, ctx: AdapterContext): boolean {
    if (key !== STATUS_KEY || !ctx.setContribution || !supports(ctx, "adapter.trackers.v1")) return false;
    const parsed = text ? parsePressureStatus(text) : undefined;
    if (parsed) ctx.state.set(STATE_KEY, parsed);
    else ctx.state.delete(STATE_KEY);
    renderPressure(ctx);
    return parsed !== undefined || !text;
  },
};
