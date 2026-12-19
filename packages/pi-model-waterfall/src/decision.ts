import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { isUsageStale, selectGooglePool, type ProviderUsage, type UsageWindow } from "@justmytwospence/pi-subscription-usage";

/** Physical model IDs only: a virtual model must never route to another virtual model. */
export const SUPPORTED_WATERFALL_MODELS = [
  { provider: "anthropic", id: "claude-opus-5-5" },
  { provider: "openai", id: "gpt-6.1-sol" },
  { provider: "google", id: "antigravity-gemini-4-neon" },
  { provider: "google-ai-ultra", id: "gemini-4-neon" },
  { provider: "muse-code", id: "muse-wonder-1.0" },
] as const;

export type WaterfallProvider = typeof SUPPORTED_WATERFALL_MODELS[number]["provider"];
export const DEFAULT_WATERFALL_ORDER = ["anthropic", "openai", "google-ai-ultra"] as const satisfies readonly WaterfallProvider[];
/** Resolve a validated configured active order against the supported physical catalog. */
export function waterfallModels(order: readonly WaterfallProvider[]) {
  return order.map(provider => SUPPORTED_WATERFALL_MODELS.find(model => model.provider === provider)!);
}
/** An `order` entry: a supported provider, or `hybrid:<id>` naming a hybrid family from model-families.json. */
export type WaterfallEntry = WaterfallProvider | `hybrid:${string}`;
export const HYBRID_RUNG = /^hybrid:[a-z0-9][a-z0-9-]*$/;
/** A provider rung is skipped once an applicable window reaches this percentage. */
export const PROVIDER_THRESHOLD = 95;
/**
 * A hybrid rung is skipped once any member's window reaches this, earlier than a provider rung:
 * it draws on two subscriptions at once, so it yields while each still has room on its own.
 */
export const HYBRID_THRESHOLD = 80;
/** One configured rung with the models it gates on; a hybrid's gates are one model per member provider. */
export interface ResolvedRung {
  /** The provider, or `hybrid:<id>`. */
  key: string;
  /** The model the session switches to when the rung is chosen. */
  provider: string;
  id: string;
  gates: { provider: WaterfallProvider; id: string }[];
  error?: string;
}
export type WaterfallCandidate = {
  provider: string;
  /** The rung key when it differs from the provider (a hybrid). */
  rung?: string;
  /** A hybrid's per-provider checks; the candidate itself is the switch target's. */
  parts?: WaterfallCandidate[];
  model: string;
  reading?: ProviderUsage;
  /** A verified subscription transport, credential, account and model entitlement. */
  verified: boolean;
  /** Physical level after Pi's model-specific clamp, never the virtual level. */
  thinkingLevel?: ThinkingLevel;
  quotaVariant?: string;
  reason?: string;
  /** Muse has not been used in this window: no windows exist yet, and none can be exhausted. */
  noUsage?: boolean;
};
export type WaterfallDecision = {
  chosen?: WaterfallCandidate;
  skipped: Array<{ provider: string; reason: string }>;
};

const validPercent = (percent: unknown): percent is number =>
  typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100;

/**
 * Reject unknown windows rather than treating an absent number as unused quota.
 * Callers must first select only windows applicable to this physical model/pool.
 */
export type AllowanceInspection = {
  state: "available" | "exhausted" | "unknown";
  reason?: string;
  resetAt?: number;
  blockingQuota?: { scope: "shared" | "model" | "variant"; label: string };
  /** The most-used applicable window, once every window is validated. */
  tightest?: { label: string; used: number };
};
export function inspectAllowance(reading: ProviderUsage | undefined, now: number, threshold = PROVIDER_THRESHOLD): AllowanceInspection {
  const unknown = (reason: string): AllowanceInspection => ({ state: "unknown", reason });
  if (!reading || reading.state !== "ready") return unknown(reading?.reason ?? "Subscription allowance is unavailable.");
  if (reading.observedAt === undefined || !Number.isFinite(reading.observedAt) || reading.observedAt > now + 30_000 ||
      isUsageStale(reading, now)) return unknown("Subscription allowance is stale or its reset is due.");
  if (!reading.windows.length) return unknown("No applicable subscription allowance window was reported.");
  for (const window of reading.windows) {
    if (!validPercent(window.used)) return unknown(`${window.label} allowance percentage is unknown.`);
    if (window.observedAt !== undefined && (!Number.isFinite(window.observedAt) || window.observedAt > now || now - window.observedAt >= 600_000))
      return unknown(`${window.label} allowance is stale.`);
    if (window.reset === undefined || !Number.isFinite(window.reset) || window.reset <= now)
      return unknown(`${window.label} allowance reset is unknown or due.`);
  }
  // Validate every applicable observation before claiming exhaustion/reset metadata.
  const peak = reading.windows.reduce((max, window) => window.used! > max.used! ? window : max);
  const tightest = { label: peak.label, used: peak.used! };
  const spent = reading.windows.filter(window => window.used! >= threshold);
  const first = spent[0];
  if (first) {
    const kind = threshold === PROVIDER_THRESHOLD ? "waterfall" : "hybrid";
    return { state: "exhausted", reason: `${first.label} allowance is ${first.used}% used (${threshold}% ${kind} threshold).`,
      resetAt: Math.max(...spent.map(window => window.reset!)),
      ...(first.scope ? { blockingQuota: { scope: first.scope, label: first.label } } : {}), tightest };
  }
  if (reading.access?.limitReached === true || reading.access?.allowed === false)
    return { state: "exhausted", reason: "Subscription limit reached.", tightest };
  return { state: "available", tightest };
}

/** Compatibility wrapper used by selection; inspection also supplies display state. */
export function evaluateAllowance(reading: ProviderUsage | undefined, now: number, threshold = PROVIDER_THRESHOLD): string | undefined {
  return inspectAllowance(reading, now, threshold).reason;
}

/** Why a candidate is not eligible, or undefined when it is. A hybrid needs every part eligible, below HYBRID_THRESHOLD. */
export function candidateReason(candidate: WaterfallCandidate, now: number, threshold = PROVIDER_THRESHOLD): string | undefined {
  if (candidate.parts) {
    for (const part of candidate.parts) {
      const reason = candidateReason(part, now, HYBRID_THRESHOLD);
      if (reason) return `${part.provider}: ${reason}`;
    }
    return undefined;
  }
  return !candidate.verified ? candidate.reason ?? "Subscription routing is not verified." : candidate.noUsage ? undefined : evaluateAllowance(candidate.reading, now, threshold);
}

/** The first verified rung with all of its applicable windows below its threshold (95%, or 80% for a hybrid) wins. */
export function chooseWaterfall(candidates: readonly WaterfallCandidate[], now: number): WaterfallDecision {
  const skipped: WaterfallDecision["skipped"] = [];
  for (const candidate of candidates) {
    const reason = candidateReason(candidate, now);
    if (!reason) return { chosen: candidate, skipped };
    skipped.push({ provider: candidate.rung ?? candidate.provider, reason });
  }
  return { skipped };
}

/** Do not mistake other models' limits for this model's own applicable windows. */
export function forPhysicalModel(reading: ProviderUsage, model: string): ProviderUsage {
  const windows: UsageWindow[] = reading.provider === "google" ? selectGooglePool(reading, model) :
    reading.windows.filter((window) => !window.model || window.model === model);
  return { ...reading, windows };
}
