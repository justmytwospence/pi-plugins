// Continues idle prompt-cache warming past Pi's 30-minute idle window by replaying the session's
// last provider request with a one-token cap, while a return before the next expiry is likely
// enough to pay for it (core `decideWarm` with the return hazard). Pi-only.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { CacheView, ModelInfo, WarmRecord } from "./clock.ts";
import { type Settings, type WarmDecision, decideWarm, formatDuration, tier, warmDeadline, warmDelayMs } from "./core.ts";

/** Mirrors pi-ai's `CACHE_WARMING_MAX_IDLE_AGE_MS` (not exported by the pinned pi-ai): Pi's own idle warming. */
export const PI_IDLE_WARM_MS = 30 * 60_000;
/** The largest gap between a captured payload and the assistant message's timestamp that still counts as the same request. */
export const CAPTURE_SLACK_MS = 5 * 60_000;
export const REPLAY_APIS = new Set(["anthropic-messages", "openai-responses", "azure-openai-responses", "openai-completions"]);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

// Copied from pi-compact-plan's splice.ts (plugins stay independent).
/** The text of a session entry's message (a prompt, a tool result, a custom message). */
export function entryText(entry: unknown): string {
  if (!isObject(entry)) return "";
  const message = isObject(entry.message) ? entry.message : entry.type === "custom_message" ? entry : undefined;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b): b is Json => isObject(b) && b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
}

/**
 * Whether a provider request is the session's own conversation request: on the session's model,
 * and ending with the session's latest entry. A compaction or branch summary request on the same
 * model ends with its own instructions instead.
 */
export function isConversationRequest(payload: unknown, modelId: string | undefined, leafText: string): boolean {
  if (!isObject(payload)) return false;
  if (modelId && typeof payload.model === "string" && payload.model !== modelId) return false;
  const list = Array.isArray(payload.messages) ? payload.messages : Array.isArray(payload.input) ? payload.input : undefined;
  if (!list?.length) return false;
  const probe = leafText.trim().slice(-200).trim();
  if (!probe) return true;
  const tail = JSON.stringify(list.slice(-3));
  return tail.includes(JSON.stringify(probe).slice(1, -1));
}

export type ReplayResult = { ok: true; payload: Json } | { ok: false; reason: string };

/** The captured request with the refresh's output cap and stream settings: everything else is the session's, byte for byte. */
export function replayPayload(api: string, captured: unknown, generated: unknown): ReplayResult {
  if (!isObject(captured) || !isObject(generated)) return { ok: false, reason: "no copy of the session's last request" };
  if (!REPLAY_APIS.has(api)) return { ok: false, reason: `the ${api} API is not replayed` };
  if (typeof captured.model === "string" && typeof generated.model === "string" && captured.model !== generated.model) {
    return { ok: false, reason: `the session's last request used ${captured.model}` };
  }
  if (api === "anthropic-messages" && isObject(captured.thinking) && captured.thinking.type === "enabled") {
    return { ok: false, reason: "budget thinking cannot be replayed with a one-token cap" };
  }
  if (api !== "anthropic-messages" && api !== "openai-completions" && captured.previous_response_id) {
    return { ok: false, reason: "chained responses cannot be replayed" };
  }
  const payload = structuredClone(captured);
  for (const key of ["max_tokens", "max_output_tokens", "max_completion_tokens"]) {
    delete payload[key];
    if (key in generated) payload[key] = structuredClone(generated[key]);
  }
  for (const key of ["stream", "stream_options"]) {
    if (key in generated) payload[key] = structuredClone(generated[key]);
    else delete payload[key];
  }
  return { ok: true, payload };
}

export type WarmState =
  | { kind: "off"; reason: string }
  | { kind: "pi"; reason: string }
  | { kind: "planned"; at: number; ttlMs: number; decision: WarmDecision }
  | { kind: "warming" }
  | { kind: "stopped"; reason: string };

const pct = (p: number) => `${(p * 100).toFixed(1)}%`;

interface Captured {
  api: string;
  provider: string;
  model: string;
  payload: unknown;
  at: number;
}

interface Registry {
  find(provider: string, id: string): unknown;
  complete?(model: unknown, context: unknown, options: unknown): Promise<{
    stopReason?: string;
    errorMessage?: string;
    usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
  }>;
}

export interface WarmerDeps {
  append(record: WarmRecord): void;
  warmed(cost: number): void;
  piMode(): "off" | "streaming" | "idle";
  now?: () => number;
}

export class IdleWarmer {
  private captured: Captured | undefined;
  private stoppedFor: number | undefined;
  private stopReason = "";
  private controller: AbortController | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: WarmerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The session's latest conversation request (kept by reference; cloned when replayed). */
  capture(api: string, provider: string, model: string, payload: unknown): void {
    this.captured = { api, provider, model, payload, at: this.now() };
  }

  /** The context or model changed, or a run started: drop any refresh in flight. */
  reset(): void {
    this.controller?.abort();
    this.controller = undefined;
  }

  forget(): void {
    this.reset();
    this.captured = undefined;
    this.stoppedFor = undefined;
  }

  state(view: CacheView | undefined, info: ModelInfo | undefined, settings: Settings, running: boolean): WarmState {
    if (!settings.enabled || !settings.warm.enabled) return { kind: "off", reason: "warm.enabled is false" };
    const mode = this.deps.piMode();
    if (mode !== "idle") return { kind: "off", reason: `Pi's cacheWarming is "${mode}"` };
    if (running) return { kind: "pi", reason: "the agent is running; Pi keeps its cache warm" };
    if (!view || view.cold) return { kind: "stopped", reason: view ? "the cache is cold" : "nothing is cached" };
    if (info?.ttlMs === undefined || info.likely || !info.price) {
      return { kind: "off", reason: `no guaranteed cache lifetime and price for ${info?.provider}/${info?.id}` };
    }
    if (this.stoppedFor === view.last.realAt) return { kind: "stopped", reason: this.stopReason };
    const captured = this.captured;
    if (!captured || captured.provider !== view.last.provider || captured.model !== view.last.model ||
        Math.abs(view.last.realAt - captured.at) > CAPTURE_SLACK_MS) {
      return { kind: "stopped", reason: "this process did not see the last request (after a reload or resume); warming resumes after the next one" };
    }
    const ttl = info.ttlMs;
    const delay = warmDelayMs(ttl);
    if (delay === undefined) return { kind: "off", reason: "the cache lifetime is too short" };
    const at = view.last.at + delay;
    if (at < view.last.realAt + PI_IDLE_WARM_MS) return { kind: "pi", reason: "Pi's cacheWarming covers the first 30m idle" };
    if (at > warmDeadline(view.last.realAt, ttl, settings)) {
      return { kind: "stopped", reason: `past the idle limit (warm.idleMinutes: ${settings.warm.idleMinutes[tier(ttl)]}m)` };
    }
    const decision = decideWarm(view.last.tokens, info.price, ttl, true, settings, at - view.last.realAt);
    if (decision.action === "stop") {
      return { kind: "stopped", reason: `a return within ${formatDuration(ttl)} is ${pct(decision.probability)} likely, too little to pay for a refresh` };
    }
    if (this.controller) return { kind: "warming" };
    return { kind: "planned", at, ttlMs: ttl, decision };
  }

  /** Called every second: sends the refresh when it is due. */
  tick(ctx: ExtensionContext, view: CacheView | undefined, info: ModelInfo | undefined, settings: Settings, running: boolean): void {
    const s = this.state(view, info, settings, running);
    if (s.kind !== "planned" || !view || this.now() < s.at) return;
    if (this.now() > s.at + Math.floor((s.ttlMs - (s.at - view.last.at)) / 2)) {
      this.stop(view.last.realAt, "the refresh time passed (the machine slept?)");
      return;
    }
    void this.fire(ctx, view.last.realAt);
  }

  private async fire(ctx: ExtensionContext, realAt: number): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const startedAt = this.now();
    const captured = this.captured!;
    let reason: string | undefined;
    try {
      const registry = ctx.modelRegistry as unknown as Registry;
      const model = registry.find(captured.provider, captured.model);
      if (typeof registry.complete !== "function" || !model) {
        this.stop(realAt, "the model registry cannot send a refresh");
        return;
      }
      let sessionId: string | undefined;
      try {
        sessionId = ctx.sessionManager.getSessionId();
      } catch {
        // No id: the request goes without one.
      }
      const reply = await registry.complete(
        model,
        { systemPrompt: "", messages: [{ role: "user", content: [{ type: "text", text: "." }], timestamp: startedAt }], tools: [] },
        {
          maxTokens: 1,
          maxRetries: 0,
          signal: controller.signal,
          ...(sessionId ? { sessionId } : {}),
          onPayload: (generated: unknown) => {
            const result = replayPayload(captured.api, captured.payload, generated);
            if (!result.ok) {
              reason = result.reason;
              throw new Error(result.reason);
            }
            return result.payload;
          },
        },
      );
      if (controller.signal.aborted) return;
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        this.stop(realAt, reason ?? reply.errorMessage ?? "the refresh failed");
        return;
      }
      const usage = reply.usage ?? {};
      const cost = usage.cost?.total ?? 0;
      this.deps.append({
        at: startedAt,
        provider: captured.provider,
        model: captured.model,
        usage: { input: usage.input ?? 0, output: usage.output ?? 0, cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0, cost: { total: cost } },
      });
      this.deps.warmed(cost);
      if (!(usage.cacheRead && usage.cacheRead > 0)) this.stop(realAt, "the refresh missed the cache, so the replay no longer matches");
    } catch (error) {
      if (!controller.signal.aborted) this.stop(realAt, reason ?? (error instanceof Error ? error.message : String(error)));
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
  }

  private stop(realAt: number, reason: string): void {
    this.stoppedFor = realAt;
    this.stopReason = reason;
  }

  describe(s: WarmState, now: number): string {
    switch (s.kind) {
      case "off": return `off (${s.reason})`;
      case "pi": return `Pi's cacheWarming (${s.reason}); cache guard continues after 30m idle`;
      case "planned":
        return `cache guard refreshes in ${formatDuration(Math.max(0, s.at - now))} (a return within ${formatDuration(s.ttlMs)} is ${pct(s.decision.probability)} likely; expected saving ~$${s.decision.expectedSavings.toFixed(2)})`;
      case "warming": return "cache guard is refreshing now";
      case "stopped": return `stopped: ${s.reason}`;
    }
  }
}
