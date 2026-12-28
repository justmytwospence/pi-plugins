import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { neonQuotaIssue, neonQuotaVariant, createProviderUsageCollector, MUSE_NO_USAGE_REASON, readCodexUsage, readGoogleAiUltraToken, readPiAnthropicUsage, type ProviderUsage, type UsageSource } from "@justmytwospence/pi-subscription-usage";
import { chooseWaterfall, inspectAllowance, HYBRID_THRESHOLD, forPhysicalModel, DEFAULT_WATERFALL_ORDER, HYBRID_RUNG, SUPPORTED_WATERFALL_MODELS, type ResolvedRung, type WaterfallCandidate, type WaterfallEntry, type WaterfallProvider } from "./decision.ts";
import { TIERS, familyName, hybridTierModels, latestInFamily, loadFamilyTable, type ModelInfo } from "./model-families.ts";
import { loadWaterfallConfig } from "./config.ts";
import { WATERFALL_CHANNEL, type WaterfallRequest, type WaterfallRung, type WaterfallSnapshot } from "./waterfall-contract.ts";

const cancelled = () => new Error("Waterfall quota check cancelled.");
/** Rung state is display-only; reassess at most this often outside a route. */
const ASSESS_MS = 60_000;

/** The configured entries with the models they gate on. A hybrid gates on one model per member provider. */
export function resolveRungs(order: readonly WaterfallEntry[], registry: { getAll?(): unknown[] } | undefined): ResolvedRung[] {
  let all: (ModelInfo & { api?: string })[] | undefined;
  const models = () => {
    if (!all) { try { all = (registry?.getAll?.() ?? []) as (ModelInfo & { api?: string })[]; } catch { all = []; } }
    return all;
  };
  return order.map((entry): ResolvedRung => {
    if (!HYBRID_RUNG.test(entry)) {
      const model = SUPPORTED_WATERFALL_MODELS.find(supported => supported.provider === entry)!;
      // The supported id names its family: a newer registered generation (Opus 5.6 over 5.5) takes the rung.
      const registered = models().filter(item => item.api !== "pi-virtual" && item.provider === model.provider);
      const latest = registered.length ? latestInFamily(loadFamilyTable(models()), `${model.provider}/${model.id}`, registered) : `${model.provider}/${model.id}`;
      const id = latest.slice(model.provider.length + 1);
      return { key: model.provider, provider: model.provider, id, gates: [{ provider: model.provider, id }] };
    }
    const key = entry, id = entry.slice("hybrid:".length);
    const broken = (error: string): ResolvedRung => ({ key, provider: key, id: key, gates: [], error });
    const table = loadFamilyTable(models());
    const hybrid = table.hybrids.find(item => item.id === id);
    if (!hybrid?.enabled) return broken(`Hybrid family "${id}" is not defined or switched off.`);
    const physical = models().filter(model => model.api !== "pi-virtual" && SUPPORTED_WATERFALL_MODELS.some(supported => supported.provider === model.provider));
    const gates: ResolvedRung["gates"] = [];
    let target: { provider: string; id: string; tier: number } | undefined;
    for (const member of hybrid.members) {
      const found = hybridTierModels(table, { ...hybrid, members: [member] }, physical, member.tiers[0]!)[0];
      if (!found) return broken(`No subscription model of ${familyName(member.family)} is registered.`);
      const slash = found.indexOf("/");
      const provider = found.slice(0, slash) as WaterfallProvider, modelId = found.slice(slash + 1);
      if (!gates.some(gate => gate.provider === provider)) gates.push({ provider, id: modelId });
      const tier = Math.max(...member.tiers.map(item => TIERS.indexOf(item)));
      if (!target || tier > target.tier) target = { provider, id: modelId, tier };
    }
    return { key, provider: target!.provider, id: target!.id, gates };
  });
}

/**
 * Classify one checked rung for display: why it would or would not be chosen now. A hybrid's members
 * report their provider's own state (95%), which other plugins read as provider exhaustion; the hybrid
 * itself is exhausted once any member reaches HYBRID_THRESHOLD.
 */
export function rungState(candidate: WaterfallCandidate, now: number, threshold?: number): WaterfallRung {
  if (candidate.parts) {
    const members = candidate.parts.map(part => rungState(part, now));
    const gates = candidate.parts.map(part => ({ ...rungState(part, now, HYBRID_THRESHOLD), provider: part.provider }));
    const base = { provider: candidate.rung ?? candidate.provider, model: candidate.model, members };
    const tightest = members.flatMap(member => member.tightest ? [member.tightest] : []).sort((a, b) => b.used - a.used)[0];
    const exhausted = gates.filter(member => member.state === "exhausted");
    const prefixed = (member: WaterfallRung) => member.reason ? `${member.provider}: ${member.reason}` : undefined;
    if (exhausted.length) {
      const resets = exhausted.flatMap(member => member.resetAt === undefined ? [] : [member.resetAt]);
      return { ...base, state: "exhausted", ...(prefixed(exhausted[0]!) ? { reason: prefixed(exhausted[0]!) } : {}),
        ...(resets.length ? { resetAt: Math.max(...resets) } : {}), ...(tightest ? { tightest } : {}) };
    }
    const open = members.find(member => member.state !== "available");
    if (open) return { ...base, state: "unknown", ...(prefixed(open) ? { reason: prefixed(open) } : {}), ...(tightest ? { tightest } : {}) };
    return { ...base, state: "available", ...(tightest ? { tightest } : {}) };
  }
  const { provider, model } = candidate;
  if (!candidate.verified) {
    const reason = candidate.reason ?? "Subscription routing is not verified.";
    return { provider, model, state: "unknown", reason };
  }
  if (candidate.noUsage) return { provider, model, state: "available" };
  const inspected = inspectAllowance(candidate.reading, now, threshold);
  // Scoped blocking metadata describes Google's binding allowance, not inference rejection.
  const { blockingQuota, ...state } = inspected;
  return { provider, model, ...state, ...(provider === "google" && blockingQuota ? { blockingQuota } : {}) };
}

/** An argument that names the model, provider or both: an explicit choice the waterfall must not override. */
export function explicitModelArg(argv: readonly string[]): boolean {
  return argv.some(arg => arg === "--model" || arg === "-m" || arg === "--provider" || arg.startsWith("--model=") || arg.startsWith("--provider="));
}

/** Cancellation also works when a registry or collector implementation ignores AbortSignal. */
async function interruptible<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) throw cancelled();
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(cancelled()); };
    signal.addEventListener("abort", abort, { once: true });
    work.then(value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); });
    if (signal.aborted) abort();
  });
}

export default function modelWaterfall(pi: ExtensionAPI): void {
  let collector = createProviderUsageCollector();
  let snapshot: WaterfallSnapshot = { version: 1, skipped: [], observedAt: Date.now() };
  // Rung state survives route-snapshot clears: it describes the subscriptions, not a branch.
  let rungs: { list: WaterfallRung[]; at: number } | undefined;
  let activeRungs = resolveRungs(DEFAULT_WATERFALL_ORDER, undefined);
  let configError: string | undefined;
  let session = 0, assessingSession: number | undefined, assessedAt = 0;
  let ticker: ReturnType<typeof setInterval> | undefined;
  const clear = () => { snapshot = { version: 1, skipped: [], observedAt: Date.now() }; };
  const assess = async (ctx: ExtensionContext | undefined, force = false) => {
    if (!ctx?.modelRegistry || !activeRungs.length || assessingSession === session || (!force && Date.now() - assessedAt < ASSESS_MS)) return;
    const mine = session, models = activeRungs;
    assessingSession = mine; assessedAt = Date.now();
    try {
      const level = (pi.getThinkingLevel?.() ?? "medium") as ThinkingLevel;
      const list: WaterfallRung[] = [];
      for (const physical of models) {
        if (mine !== session) return;
        const checked = await rungCandidate(ctx, physical, level).catch((): WaterfallCandidate =>
          ({ provider: physical.key, model: physical.id, verified: false, reason: "Subscription quota read failed." }));
        list.push(rungState(checked, Date.now()));
      }
      if (mine === session) rungs = { list, at: Date.now() };
    } finally { if (assessingSession === mine) assessingSession = undefined; }
  };
  const stopTicker = () => { if (ticker) clearInterval(ticker); ticker = undefined; };
  pi.on("session_start", (event: { reason?: string } | undefined, ctx) => {
    clear(); session++; rungs = undefined; assessedAt = 0; collector.dispose(); collector = createProviderUsageCollector();
    stopTicker();
    if (!ctx) return;
    const policy = loadWaterfallConfig(ctx.cwd, getAgentDir());
    activeRungs = resolveRungs(policy.order, ctx.modelRegistry); configError = policy.error;
    if (configError && ctx.hasUI) ctx.ui.notify(`Waterfall: ${configError}`, "warning");
    if (!activeRungs.length) return;
    void assess(ctx, true);
    if (ctx.hasUI && (event?.reason === "startup" || event?.reason === "new") && !explicitModelArg(process.argv)) void pickStartModel(ctx, session);
    // Allowances reset while a session sits idle; quota reads are cached for minutes.
    ticker = setInterval(() => void assess(ctx), 5 * ASSESS_MS);
    ticker.unref?.();
  });
  pi.on("agent_settled", (_event, ctx) => { void assess(ctx); });
  pi.on("session_shutdown", () => { clear(); session++; rungs = undefined; stopTicker(); collector.dispose(); });
  pi.events.on(WATERFALL_CHANNEL, (value: unknown) => {
    const request = value as WaterfallRequest;
    if (request?.kind !== "query") return;
    const order = activeRungs.map(({ key, id }) => ({ provider: key, model: id }));
    request.snapshot = structuredClone(rungs ? { ...snapshot, order, rungs: rungs.list, rungsObservedAt: rungs.at } : { ...snapshot, order });
  });

  /** A provider rung is one check; a hybrid rung checks every gate, and is the switch target's candidate. */
  const rungCandidate = async (ctx: ExtensionContext, rung: ResolvedRung, level: ThinkingLevel, signal?: AbortSignal): Promise<WaterfallCandidate> => {
    if (rung.error) return { provider: rung.key, model: rung.id, rung: rung.key, verified: false, reason: rung.error };
    if (!rung.key.startsWith("hybrid:")) return candidate(ctx, rung.gates[0]!, level, signal);
    const parts: WaterfallCandidate[] = [];
    for (const gate of rung.gates) parts.push(await candidate(ctx, gate, level, signal));
    const target = parts.find(part => part.provider === rung.provider && part.model === rung.id)
      ?? { provider: rung.provider, model: rung.id, verified: false };
    const open = parts.find(part => !part.verified);
    return { ...target, rung: rung.key, parts, verified: !open,
      ...(open ? { reason: `${open.provider}: ${open.reason ?? "Subscription routing is not verified."}` } : {}) };
  };

  const candidate = async (ctx: ExtensionContext, physical: { provider: WaterfallProvider; id: string }, level: ThinkingLevel, signal?: AbortSignal): Promise<WaterfallCandidate> => {
    const { provider, id } = physical;
    const fail = (reason: string): WaterfallCandidate => ({ provider, model: id, verified: false, reason });
    if (signal?.aborted) throw cancelled();
    let model;
    try { model = ctx.modelRegistry.find(provider, id); }
    catch { return fail("Physical subscription model is unavailable."); }
    if (!model || model.api === "pi-virtual") return fail("Physical subscription model is unavailable.");
    const endpoint = provider === "anthropic" ? "https://api.anthropic.com"
      : provider === "google" ? "https://cloudcode-pa.googleapis.com"
      : provider === "google-ai-ultra" ? "https://generativelanguage.googleapis.com/v1beta"
      : undefined;
    if (endpoint && model.baseUrl !== endpoint) return fail("The physical model has an unverified subscription endpoint.");
    try {
      if (provider !== "muse-code" && !ctx.modelRegistry.isUsingOAuth(model)) return fail("A local subscription OAuth login is required; API keys are not eligible.");
      const physicalLevel = clampThinkingLevel(model, level) as ThinkingLevel;
      const variant = provider === "google" && model.reasoning ? neonQuotaVariant(physicalLevel, model.thinkingLevelMap) : undefined;
      if (provider === "google" && !variant) return fail("The physical Neon reasoning variant cannot be verified.");
      let reading: ProviderUsage;
      let credential: string | undefined;
      if (provider === "anthropic") {
        reading = await interruptible(readPiAnthropicUsage(ctx, { signal }), signal);
        if (reading.state !== "ready") return fail("Pi Anthropic OAuth account allowance is unavailable.");
        // Weekly limits scoped to another model (named by its display name, such as
        // "Fable") do not bind this model's family (Opus, say). The all-models weekly window
        // must be known; a 5h window binds whenever the plan reports one, and is absent when it has none.
        const family = new RegExp(/^claude-([a-z]+)-/.exec(id)?.[1] ?? "opus", "i");
        const windows = reading.windows.filter(w => w.label === "5h" || w.label === "week" || family.test(w.label));
        if (!windows.some(w => w.label === "week")) return fail("Required Anthropic weekly allowance is unknown.");
        reading = { ...reading, windows };
      } else if (provider === "openai") {
        // The Codex account's windows and access state gate the ChatGPT subscription.
        reading = await interruptible(readCodexUsage(ctx, { signal }), signal);
        if (reading.state !== "ready") return fail("Codex account allowance is unavailable.");
      } else if (provider === "muse-code") {
        credential = await interruptible(ctx.modelRegistry.getApiKeyForProvider("muse-code"), signal);
        if (credential !== "muse-code-local") return fail("pi-muse-bridge's signed-in Muse CLI is required.");
        const source: UsageSource = { provider, sourceId: id, model: id, baseUrl: model.baseUrl, auth: { kind: "local-oauth", token: credential } };
        reading = await interruptible(collector.refresh(source), signal);
        if (reading.state !== "ready") {
          if (reading.reason !== MUSE_NO_USAGE_REASON) return fail("Muse subscription allowance is unavailable.");
          // Nothing used yet in this window: there is no window to exhaust.
          return { provider, model: id, verified: true, thinkingLevel: physicalLevel, noUsage: true,
            reading: { ...reading, state: "ready", observedAt: Date.now(), windows: [] } };
        }
      } else if (provider === "google-ai-ultra") {
        credential = await interruptible(readGoogleAiUltraToken(ctx.modelRegistry), signal);
        if (!credential) return fail("A local Google AI Ultra OAuth credential is unavailable.");
        const source: UsageSource = { provider, sourceId: id, model: id, baseUrl: model.baseUrl, auth: { kind: "local-oauth", token: credential } };
        reading = await interruptible(collector.refresh(source), signal);
        if (reading.state !== "ready") return fail(reading.reason ?? "Google AI Ultra subscription allowance is unavailable.");
      } else {
        credential = await interruptible(ctx.modelRegistry.getApiKeyForProvider("google"), signal);
        if (!credential) return fail("A local Antigravity OAuth credential is unavailable.");
        const source: UsageSource = { provider, sourceId: id, model: id, variant,
          baseUrl: model.baseUrl, auth: { kind: "local-oauth", token: credential } };
        reading = await interruptible(collector.refresh(source), signal);
        const issue = neonQuotaIssue(reading, variant!);
        if (issue) return fail(issue);
        // Healthy shared windows never substitute for missing or exhausted Neon quota.
        reading = forPhysicalModel(reading, id);
      }
      if (signal?.aborted) throw cancelled();
      // A credential/model can change while the read is pending. Neither the
      // previous account's observation nor a newly mapped variant is eligible.
      const current = ctx.modelRegistry.find(provider, id);
      if (!current || current.api === "pi-virtual" || current.api !== model.api || (endpoint && current.baseUrl !== endpoint) ||
          (provider !== "muse-code" && !ctx.modelRegistry.isUsingOAuth(current)) || clampThinkingLevel(current, level) !== physicalLevel ||
          (pi.getThinkingLevel?.() ?? "medium") !== level ||
          (provider === "google" && (!current.reasoning || neonQuotaVariant(physicalLevel, current.thinkingLevelMap) !== variant ||
            await interruptible(ctx.modelRegistry.getApiKeyForProvider("google"), signal) !== credential)) ||
          (provider === "google-ai-ultra" && await interruptible(readGoogleAiUltraToken(ctx.modelRegistry), signal) !== credential) ||
          (provider === "muse-code" && await interruptible(ctx.modelRegistry.getApiKeyForProvider("muse-code"), signal) !== credential))
        return fail("The subscription account or physical model changed during the quota read.");
      if (signal?.aborted) throw cancelled();
      return { provider, model: id, verified: true, thinkingLevel: physicalLevel, quotaVariant: variant, reading: forPhysicalModel(reading, id) };
    } catch {
      if (signal?.aborted) throw cancelled();
      return fail("Subscription credential or quota read failed.");
    }
  };

  /** Switch a new interactive session to the first rung under its quota. Never throws. */
  const pickStartModel = async (ctx: ExtensionContext, mine: number) => {
    try {
      const was = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const level = (pi.getThinkingLevel?.() ?? "medium") as ThinkingLevel;
      const candidates: WaterfallCandidate[] = [];
      const models = activeRungs;
      if (!models.length) return;
      for (const physical of models) {
        candidates.push(await rungCandidate(ctx, physical, level));
        if (mine !== session) return;
        if (chooseWaterfall(candidates, Date.now()).chosen) break;
      }
      if (mine !== session) return;
      const decision = chooseWaterfall(candidates, Date.now());
      const skipped = decision.skipped.map(x => ({ ...x }));
      const reasons = skipped.map(x => `${x.provider}: ${x.reason}`).join("; ");
      // The user picked a model, or sent a turn, while quota was being read.
      if ((ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined) !== was || ctx.isIdle?.() === false ||
          (pi.getThinkingLevel?.() ?? "medium") !== level) return;
      if (!decision.chosen) {
        snapshot = { version: 1, skipped, observedAt: Date.now() };
        ctx.ui.notify(`Waterfall: no subscription under quota; staying on ${was ?? "the current model"}. ${reasons}`, "warning");
        return;
      }
      const { provider, model: id, thinkingLevel, quotaVariant } = decision.chosen;
      const physical = { provider, id, thinkingLevel: thinkingLevel as string, ...(quotaVariant ? { quotaVariant } : {}) };
      if (was === `${provider}/${id}`) { snapshot = { version: 1, physical, skipped, observedAt: Date.now() }; return; }
      const target = ctx.modelRegistry.find(provider, id);
      if (!target || !(await pi.setModel(target))) {
        ctx.ui.notify(`Waterfall: could not switch to ${provider}/${id}.`, "warning");
        return;
      }
      if (mine !== session) return;
      snapshot = { version: 1, physical, skipped, observedAt: Date.now() };
      // Successful selection is silent; /waterfall and the snapshot retain the details.
    } catch {
      try { ctx.ui.notify("Waterfall: startup model check failed.", "warning"); } catch { /* UI gone. */ }
    }
  };

  pi.registerCommand("waterfall", {
    description: "Show the model this session started on and each subscription rung's state, without fetching quota",
    handler: async (_args, ctx) => {
      if (configError) { ctx.ui.notify(`Waterfall: ${configError}`, "warning"); return; }
      if (!activeRungs.length) { ctx.ui.notify("Waterfall: automatic selection disabled.", "info"); return; }
      const route = snapshot.physical ? `started on ${snapshot.physical.provider}/${snapshot.physical.id}` : "no startup choice in this session";
      const skipped = snapshot.skipped.length ? snapshot.skipped.map(x => `${x.provider}: ${x.reason}`).join("; ") : "";
      const lines = (rungs?.list ?? []).flatMap(r => r.members
        ? [`${r.provider} (${r.model}): ${r.state}${r.reason ? ` (${r.reason})` : ""}`, ...r.members.map(m => `  ${m.provider}/${m.model}: ${m.state}${m.reason ? ` (${m.reason})` : ""}`)]
        : [`${r.provider}/${r.model}: ${r.state}${r.reason ? ` (${r.reason})` : ""}`]);
      ctx.ui.notify([`Waterfall: ${route}.${skipped ? ` ${skipped}` : ""}`, ...lines].join("\n"), "info");
    },
  });
}
