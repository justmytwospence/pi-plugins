/**
 * PiFi adapter for @justmytwospence/pi-next-prompt. Self-contained: the host loads this file
 * with Node's native type stripping, so it uses erasable TypeScript only and imports nothing but the
 * types of its contract copy (`contract.ts`, erased on load).
 *
 * - Tool views (`tool.views.v1`): `offer_prompt` and `offer_terminal` read `Offered prompt <text> · displayed`.
 * - Composer suggestions (`composer.suggestions.v1`): `next-prompt:offer` entries become a
 *   `composer.suggestion` contribution in PiFi's composer; older hosts ignore it cleanly.
 * - Terminal handoff (`composer.suggestions.v2`): while a shell offer is live in Pi's terminal, the
 *   suggestion carries `accept`, then `submit` once accepted that way: the exact terminal input for
 *   that step. The plugin checks it on arrival, so a client never guesses the user's accept key.
 */

import type {
  AdapterContext as HostContext,
  AdapterFeature,
  SessionEntryInfo,
  ToolInfo,
  ToolViewData,
} from "./contract.ts";

export type AdapterContext = Pick<HostContext, "state" | "features"> &
  Partial<Pick<HostContext, "setContribution">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const OFFER_ENTRY = "next-prompt:offer";
const OFFER_KEY = "offer";
const SUGGESTION_ID = "suggestion";

/** The plugin's `pifi.state.v1` key, and where its latest value is kept. */
export const HANDOFF_STATE = "next-prompt";
const HANDOFF_KEY = "next-prompt.handoff";
const HANDOFF_FEATURE: AdapterFeature = "composer.suggestions.v2";

export type Handoff = { text: string } & ({ accept: string } | { submit: string });

export function parseHandoff(value: unknown): Handoff | undefined {
  const v = value as { version?: unknown; text?: unknown; accept?: unknown; submit?: unknown } | null | undefined;
  if (v?.version !== 1 || typeof v.text !== "string" || !v.text) return undefined;
  if (typeof v.accept === "string" && v.accept) return { text: v.text, accept: v.accept };
  if (typeof v.submit === "string" && v.submit) return { text: v.text, submit: v.submit };
  return undefined;
}

export interface StoredOffer {
  text: string;
  kind: "prompt" | "command";
}

export function parseOfferEntry(data: unknown): StoredOffer | null | undefined {
  if (!data || typeof data !== "object") return undefined;
  const d = data as { version?: unknown; text?: unknown; kind?: unknown };
  if (d.version !== 1) return undefined;
  if (d.text === null) return null;
  if (typeof d.text !== "string" || !d.text.trim()) return undefined;
  const kind = d.kind === "command" ? "command" : "prompt";
  return { text: d.text, kind };
}

export function renderOffer(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "composer.suggestions.v1")) return;
  const handoff = supports(ctx, HANDOFF_FEATURE) ? ctx.state.get<Handoff>(HANDOFF_KEY) : undefined;
  // Pi withdraws an offer once accepted; what is left to submit is still this suggestion.
  const offer = ctx.state.get<StoredOffer | null>(OFFER_KEY)
    ?? (handoff && "submit" in handoff ? { text: handoff.text, kind: "command" as const } : undefined);
  const input = !handoff || handoff.text !== offer?.text ? {}
    : "accept" in handoff ? { accept: handoff.accept } : { submit: handoff.submit };
  if (!offer?.text) {
    ctx.setContribution(SUGGESTION_ID, null);
    return;
  }
  ctx.setContribution(SUGGESTION_ID, {
    placement: "composer.suggestion",
    title: offer.kind === "command" ? "Suggested command" : "Next prompt",
    suggestion: { text: offer.text, kind: offer.kind, ...input },
    node: offer.kind === "command" ? { t: "code", text: offer.text } : { t: "text", text: offer.text },
    mobileFallback: offer.text,
  });
}

const VERBS: Record<string, { verb: string; activeVerb: string; arg: string }> = {
  offer_prompt: { verb: "Offered prompt", activeVerb: "Offering prompt", arg: "text" },
  offer_terminal: { verb: "Offered command", activeVerb: "Offering command", arg: "command" },
};

/** The plugin's result `details` (src/index.ts OfferDetails). */
type OfferDetails = { status?: string; reason?: string };

export function offerView(tool: ToolInfo): ToolViewData | undefined {
  const v = VERBS[tool.name];
  if (!v) return undefined;
  const raw = (tool.args as Record<string, unknown> | null | undefined)?.[v.arg];
  const text = typeof raw === "string" ? raw : "";
  const lines = text.split("\n");
  const details = (tool.details ?? undefined) as OfferDetails | undefined;
  const status = typeof details?.status === "string" ? details.status : tool.isError ? "blocked" : undefined;
  const meta = tool.result === undefined || !status ? [] : [status === "queued" ? "queued behind a draft" : status];
  if (status === "blocked" && typeof details?.reason === "string") meta.push(details.reason.slice(0, 80));
  return {
    kind: "other",
    verb: v.verb,
    activeVerb: v.activeVerb,
    target: `${lines[0]!.slice(0, 200)}${lines.length > 1 || lines[0]!.length > 200 ? "…" : ""}`,
    meta,
    ...(text && (lines.length > 1 || text.length > 200)
      ? { detail: tool.name === "offer_terminal" ? { t: "code", text, lang: "bash" } : { t: "markdown", text } }
      : {}),
  };
}

export default {
  onRestore: renderOffer,

  onEntry(entry: SessionEntryInfo, ctx: AdapterContext): void {
    if (entry.customType !== OFFER_ENTRY) return;
    const parsed = parseOfferEntry(entry.data);
    if (parsed === undefined) return;
    if (parsed === null) ctx.state.delete(OFFER_KEY);
    else ctx.state.set(OFFER_KEY, parsed);
    renderOffer(ctx);
  },

  /** `plugin.state.v1`: the live shell handoff; undefined or unreadable means there is none. */
  onPluginState(key: string, value: unknown, ctx: AdapterContext): void {
    // Other hosts must not see the suggestion published again for something they cannot show.
    if (key !== HANDOFF_STATE || !supports(ctx, HANDOFF_FEATURE)) return;
    const handoff = parseHandoff(value);
    if (handoff) ctx.state.set(HANDOFF_KEY, handoff);
    else ctx.state.delete(HANDOFF_KEY);
    renderOffer(ctx);
  },

  toolView: offerView,
};
