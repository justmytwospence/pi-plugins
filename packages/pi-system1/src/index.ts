import { Block, expandHint, Row, toneOfTool } from "./transcript-style.ts";
import { watch, type FSWatcher } from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { FOOTER_ACTIONS_CHANNEL, type FooterActionsRequest } from "./footer-actions.ts";
import { HERDR_BLOCKED } from "./herdr.ts";
import { createDecisionsProvider, createGeminiDecisionsProvider } from "./provider.ts";
import { SYSTEM1_STATE_CHANNEL, type System1StateRequest, type System1Status } from "./system1-contract.ts";
import {
  SYSTEM1_CHANGED,
  agentDir,
  askSystem1,
  getSystem1RuntimeSnapshot,
  installSystem1Notifications,
  readSystem1Setting,
  resetSystem1Runtime,
  resolveSystem1Route,
  setSystem1SessionStart,
  subscribeSystem1Events,
  system1Path,
  type System1Backend,
  type System1Outcome,
  type ClassifierUsage,
} from "./system1.ts";
import {
  DEFAULT_CLASSIFIER,
  inspectSystem1Status,
  openSystem1Picker,
  selectSystem1Waterfall,
  system1Label,
  system1OrderLabel,
} from "./ui.ts";

const record = () => Type.Record(Type.String(), Type.Unknown());
const criteria = Type.Record(Type.String(), Type.String());
const question = Type.Union([
  Type.Object({
    type: Type.Literal("bool"),
    instructions: Type.String(),
    criteria: Type.Object({ true: Type.String(), false: Type.String() }),
  }),
  Type.Object({ type: Type.Literal("choice"), instructions: Type.String(), criteria }),
  Type.Object({ type: Type.Literal("score"), instructions: Type.String(), criteria: Type.Array(Type.String()) }),
]);
const answer = Type.Union([
  Type.Object({ type: Type.Literal("bool"), probability: Type.Number() }),
  Type.Object({
    type: Type.Literal("choice"),
    choice: Type.String(),
    probabilities: Type.Optional(Type.Record(Type.String(), Type.Number())),
    confidence: Type.Number(),
  }),
  Type.Object({ type: Type.Literal("score"), score: Type.Number(), confidence: Type.Number() }),
]);
const usage = Type.Object({
  input: Type.Number(),
  output: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
  totalTokens: Type.Number(),
  cost: Type.Object({
    input: Type.Number(),
    output: Type.Number(),
    cacheRead: Type.Number(),
    cacheWrite: Type.Number(),
    total: Type.Number(),
  }),
});
const backendSchema = Type.Union([Type.Literal("jev"), Type.Literal("openai-decisions"), Type.Literal("gemini-decisions")]);
const failureCode = Type.Union(
  [
    "disabled",
    "cancelled",
    "selection_changed",
    "invalid_input",
    "refused",
    "missing_credentials",
    "invalid_credentials",
    "quota_exhausted",
    "rate_limited",
    "unavailable_model",
    "timeout",
    "invalid_answers",
    "provider_error",
    "exhausted",
  ].map((value) => Type.Literal(value)),
);
const attempt = Type.Object({
  backend: backendSchema,
  provider: Type.String(),
  model: Type.String(),
  targetKey: Type.String(),
  status: Type.Union(["failed", "succeeded", "cooldown", "probing"].map((value) => Type.Literal(value))),
  code: Type.Optional(failureCode),
  reason: Type.Optional(Type.String()),
  latencyMs: Type.Number(),
  retryAt: Type.Optional(Type.Number()),
  sdkCalls: Type.Number(),
  usage: Type.Optional(usage),
});
const outputSchema = Type.Union([
  Type.Object({
    ok: Type.Literal(true),
    answers: Type.Record(Type.String(), answer),
    backend: backendSchema,
    provider: Type.String(),
    model: Type.String(),
    waterfall: Type.Array(backendSchema),
    selectionKey: Type.String(),
    targetKey: Type.String(),
    fallback: Type.Boolean(),
    attempts: Type.Array(attempt),
    latencyMs: Type.Number(),
    usage: Type.Optional(usage),
  }),
  Type.Object({
    ok: Type.Literal(false),
    code: failureCode,
    reason: Type.String(),
    attempts: Type.Array(attempt),
    latencyMs: Type.Number(),
    usage: Type.Optional(usage),
  }),
]);
const SUBCOMMANDS = ["status", "jev", "openai", "gemini", "order", "retry"];
const USAGE =
  "Use /system1, /system1 status, /system1 jev, /system1 openai, /system1 gemini, /system1 order jev openai gemini, or /system1 retry.";

// Bound and sanitize presentation only; the original tool payload remains untouched.
const display = (value: unknown, limit = 300) => {
  const text = String(value).replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};
const usageLine = (usage: ClassifierUsage) =>
  `tokens: ${usage.totalTokens} (input ${usage.input}, output ${usage.output}, cache read ${usage.cacheRead}, write ${usage.cacheWrite}); cost: ${usage.cost.total} (input ${usage.cost.input}, output ${usage.cost.output}, cache read ${usage.cost.cacheRead}, write ${usage.cost.cacheWrite})`;

function resultPresentation(data: System1Outcome, expanded: boolean): string {
  const lines: string[] = [];
  if (data.ok) {
    lines.push(`${display(data.backend)} · ${display(data.provider)}/${display(data.model)} · ${data.fallback ? "fallback" : "primary"}`);
    const entries = Object.entries(data.answers);
    for (const [name, value] of expanded ? entries : entries.slice(0, 40)) {
      const answer = value.type === "bool" ? `bool probability ${value.probability}`
        : value.type === "choice" ? `choice ${display(value.choice)} · confidence ${value.confidence}`
        : `score ${value.score} · confidence ${value.confidence}`;
      lines.push(`${display(name)}: ${answer}`);
    }
    if (!expanded && entries.length > 40) lines.push(`… ${entries.length - 40} more answer${entries.length === 41 ? "" : "s"} (expand to view)`);
  } else {
    const label = data.code === "refused" ? "Refused" : data.code === "cancelled" ? "Cancelled" : "Error";
    lines.push(`${label} (${display(data.code)}): ${display(data.reason)}`);
  }
  if (expanded) {
    lines.push(`Latency: ${data.latencyMs}ms`);
    if (data.usage) lines.push(`Usage: ${usageLine(data.usage)}`);
    lines.push(`Attempts: ${data.attempts.length}`);
    for (const item of data.attempts.slice(0, 20)) {
      lines.push(`  ${display(item.backend)} · ${display(item.provider)}/${display(item.model)} · ${display(item.status)}${item.code ? ` · ${display(item.code)}` : ""}${item.reason ? ` — ${display(item.reason)}` : ""} · ${item.latencyMs}ms · ${item.sdkCalls} calls${item.retryAt === undefined ? "" : ` · retry at ${item.retryAt}`}`);
      if (item.usage) lines.push(`    Usage: ${usageLine(item.usage)}`);
    }
    if (data.attempts.length > 20) lines.push(`  … ${data.attempts.length - 20} more attempts`);
  }
  return lines.join("\n");
}

function resultSummary(data: System1Outcome): string {
  if (data.ok) {
    const count = Object.keys(data.answers).length;
    return `${display(data.backend)} · ${count} answer${count === 1 ? "" : "s"}${data.fallback ? " · fallback" : ""}`;
  }
  const label = data.code === "refused" ? "Refused" : data.code === "cancelled" ? "Cancelled" : "Error";
  return `${label} (${display(data.code)}): ${display(data.reason)}`;
}

export default async function system1Extension(pi: ExtensionAPI): Promise<void> {
  for (const provider of [await createDecisionsProvider(), await createGeminiDecisionsProvider()])
    if (provider) pi.registerProvider(provider);
  installSystem1Notifications(pi, { priority: 100 });

  let unsubscribeRuntime: (() => void) | undefined;
  let active: { ctx: ExtensionContext; id: string } | undefined;
  let generation = 0;
  let sessionGeneration = 0;
  let revision = 0;
  let state: System1Status | undefined;
  let settingKey: string | undefined;
  let watcher: FSWatcher | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let dialogOpen = false;
  let blockedDepth = 0;
  // Counts foreign prompts only. Pi delivers native prompt-end events asynchronously,
  // so our own select may have resolved before its end event reaches this extension.
  let promptDepth = 0;
  const ownedPromptTitles = new Set<string>();
  const ownsPrompt = (event: { kind?: string; title?: string }) =>
    event.kind === "select" && typeof event.title === "string" && ownedPromptTitles.has(event.title);

  const guard = (ctx: ExtensionContext) => {
    const mine = generation;
    const manager = ctx.sessionManager;
    const id = manager.getSessionId();
    return () => {
      try {
        return (
          mine === generation &&
          !!active &&
          active.ctx.sessionManager === manager &&
          active.id === id &&
          manager.getSessionId() === id
        );
      } catch {
        return false;
      }
    };
  };

  const refresh = async (ctx: ExtensionContext) => {
    const current = guard(ctx);
    if (!current()) return;
    const mine = ++revision;
    const setting = readSystem1Setting();
    settingKey = setting.key;
    const route = resolveSystem1Route(DEFAULT_CLASSIFIER, setting);
    state = route.ok
      ? {
          waterfall: [...route.waterfall],
          candidates: route.targets.map((target) => ({ ...target, local: "unknown" as const })),
          status: "unknown",
        }
      : { waterfall: [], candidates: [], status: "unavailable" };
    const inspected = await inspectSystem1Status(ctx.modelRegistry);
    if (current() && revision === mine && readSystem1Setting().key === setting.key) state = inspected;
  };

  const stop = () => {
    generation++;
    sessionGeneration++;
    revision++;
    active = undefined;
    state = undefined;
    settingKey = undefined;
    unsubscribeRuntime?.();
    unsubscribeRuntime = undefined;
    if (debounce) clearTimeout(debounce);
    debounce = undefined;
    watcher?.close();
    watcher = undefined;
    dialogOpen = false;
    blockedDepth = 0;
    promptDepth = 0;
    ownedPromptTitles.clear();
  };

  const open = async (ctx: ExtensionContext, action?: readonly System1Backend[] | "retry") => {
    const current = guard(ctx);
    if (!current()) return;
    if (!ctx.isIdle()) {
      ctx.ui.notify("Wait for the current turn to finish before changing System 1 or resetting cooldowns.", "warning");
      return;
    }
    if (dialogOpen || blockedDepth || promptDepth) return;
    if (action === "retry") {
      resetSystem1Runtime(ctx.modelRegistry);
      pi.events.emit(SYSTEM1_CHANGED, { reset: true });
      ctx.ui.notify("System 1 cooldowns reset; the next judgment retries the configured order.", "info");
      await refresh(ctx);
      return;
    }
    dialogOpen = true;
    const ui = ctx.ui;
    const pickerCtx: ExtensionContext = Object.create(ctx);
    Object.defineProperty(pickerCtx, "ui", {
      value: {
        ...ui,
        select: (...args: Parameters<typeof ui.select>) => {
          // Record ownership before Pi queues ui_prompt_start. Retain these bounded
          // picker/confirmation titles until shutdown so late end events stay owned.
          ownedPromptTitles.add(args[0]);
          return ui.select(...args);
        },
      },
    });
    try {
      // Our whileBlocked hold accounts for one; foreign holds/prompts still cancel.
      const canApply = () => current() && ctx.isIdle() && blockedDepth <= 1 && promptDepth === 0;
      if (action) await selectSystem1Waterfall(pi, pickerCtx, action, canApply);
      else await openSystem1Picker(pi, pickerCtx, canApply);
      if (current()) await refresh(ctx);
    } finally {
      if (current()) dialogOpen = false;
    }
  };

  pi.events.on(SYSTEM1_STATE_CHANNEL, (data: unknown) => {
    const request = data as Partial<System1StateRequest> | undefined;
    // Synchronous discovery reads only this published snapshot: no filesystem or auth access.
    if (request?.version === 1 && state) request.state = structuredClone(state);
  });
  pi.events.on(SYSTEM1_CHANGED, () => {
    if (active) void refresh(active.ctx);
  });
  pi.events.on(HERDR_BLOCKED, (data: unknown) => {
    if (!active || !data || typeof data !== "object") return;
    const held = (data as { active?: unknown }).active;
    if (held === true) blockedDepth++;
    else if (held === false) blockedDepth = Math.max(0, blockedDepth - 1);
  });
  pi.on("ui_prompt_start", (event) => {
    if (active && !ownsPrompt(event)) promptDepth++;
  });
  pi.on("ui_prompt_end", (event) => {
    if (active && !ownsPrompt(event)) promptDepth = Math.max(0, promptDepth - 1);
  });

  pi.events.on(FOOTER_ACTIONS_CHANNEL, (data: unknown) => {
    const request = data as Partial<FooterActionsRequest> | undefined;
    const ctx = active?.ctx;
    if (
      !ctx?.hasUI ||
      ctx.mode !== "tui" ||
      !request ||
      request.version !== 1 ||
      !request.actions ||
      typeof request.actions !== "object" ||
      Array.isArray(request.actions)
    )
      return;
    if (dialogOpen || blockedDepth || promptDepth || !ctx.isIdle()) return;
    const current = guard(ctx);
    request.actions["system1.open"] = {
      label: "System 1 order",
      key: "/system1",
      run: async () => {
        if (current()) await open(ctx);
      },
    };
  });

  pi.registerCommand("system1", {
    description: "System 1 order: picker, status, jev, openai, gemini, order, retry",
    getArgumentCompletions: (prefix) =>
      SUBCOMMANDS.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (!arg) return open(ctx);
      if (arg === "jev") return open(ctx, ["jev"]);
      if (arg === "openai") return open(ctx, ["openai-decisions"]);
      if (arg === "gemini") return open(ctx, ["gemini-decisions"]);
      if (arg === "retry") return open(ctx, "retry");
      const words = arg.split(/\s+/u);
      if (words[0] === "order") {
        const waterfall = words
          .slice(1)
          .map((value) => (value === "openai" ? "openai-decisions" : value === "gemini" ? "gemini-decisions" : value));
        if (
          waterfall.length > 0 &&
          waterfall.length <= 3 &&
          waterfall.every((value) => value === "jev" || value === "openai-decisions" || value === "gemini-decisions") &&
          new Set(waterfall).size === waterfall.length
        ) {
          return open(ctx, waterfall as System1Backend[]);
        }
      }
      if (arg !== "status") {
        ctx.ui.notify(USAGE, "warning");
        return;
      }
      const current = guard(ctx);
      const setting = readSystem1Setting();
      const status = await inspectSystem1Status(ctx.modelRegistry);
      if (!current() || readSystem1Setting().key !== setting.key) return;
      const runtime = getSystem1RuntimeSnapshot(ctx.modelRegistry, DEFAULT_CLASSIFIER);
      const now = Date.now();
      ctx.ui.notify(
        [
          `System 1 order: ${setting.ok ? system1OrderLabel(setting.waterfall) : "unavailable"}`,
          ...(setting.ok ? [] : [setting.reason]),
          `Configuration: ${system1Path()}`,
          ...status.candidates.map(
            (candidate) =>
              `${system1Label(candidate.backend)}: ${candidate.provider}/${candidate.model}; local: ${candidate.local}${candidate.cooldownUntil && candidate.cooldownUntil > now ? `; cooldown: ${Math.ceil((candidate.cooldownUntil - now) / 1000)}s remaining` : ""}${candidate.lastFailure ? `; last failure: ${candidate.lastFailure.code}` : ""}`,
          ),
          ...(status.sessionStart ? [`Session start: ${system1Label(status.sessionStart)}`] : []),
          status.lastUsed
            ? `Last main-registry route: ${system1Label(status.lastUsed.backend)}${status.lastUsed.fallback ? "* (fallback)" : ""} — ${status.lastUsed.provider}/${status.lastUsed.model}`
            : "Last main-registry route: unknown",
          ...(runtime.lastOutcome?.attempts
            .filter((attempt) => attempt.status !== "succeeded")
            .map(
              (attempt) =>
                `Attempt ${system1Label(attempt.backend)}: ${attempt.status}; ${attempt.code ?? "pending"}${attempt.reason ? ` — ${attempt.reason}` : ""}`,
            ) ?? []),
          ...(status.nextRetryAt === undefined
            ? []
            : [`Next retry eligible: ${new Date(status.nextRetryAt).toISOString()}`]),
          "Retry scope: this Pi process and its in-process views only; no background probes.",
          "Disabled individual features stay disabled.",
          "Pro API credits: billing source not verified by Pi",
        ].join("\n"),
        status.status === "unavailable" ? "warning" : "info",
      );
    },
  });

  pi.registerTool({
    name: "system1_judge",
    label: "System 1 judgment",
    description:
      "Judge supplied evidence using the configured native System 1 waterfall. Operational failures and safety refusals may advance to the next configured backend; valid judgments do not. Accepts native bool, choice, and score questions and returns actual winner, fallback, attempts and reported usage. Does not execute suggested actions.",
    parameters: Type.Object({ state: record(), questions: Type.Record(Type.String(), question) }),
    outputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false },
    ...({ ccstyleOwnCall: true, ccstyleOwnResult: true } as const),
    renderShell: "self",
    renderCall(args, theme, context) {
      const entries = Object.values(args?.questions ?? {});
      const counts = new Map<string, number>();
      for (const entry of entries) {
        const type = typeof entry?.type === "string" ? display(entry.type, 30) : "unknown";
        counts.set(type, (counts.get(type) ?? 0) + 1);
      }
      const types = [...counts].map(([type, count]) => `${type}: ${count}`).join(", ");
      return new Row(theme, () => ({
        tone: toneOfTool(context ?? {}, context?.lastComponent !== undefined),
        title: "System 1",
        detail: `${entries.length} question${entries.length === 1 ? "" : "s"}${types ? ` (${types})` : ""}`,
      }));
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      const data = result.details as System1Outcome | undefined;
      const tone = toneOfTool({ ...(context ?? {}), isPartial }, !isPartial);
      if (!data || typeof data.ok !== "boolean") {
        const literal = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
        if (!literal) return new Text(theme.fg("muted", `   ↳ ${isPartial ? "Judgment pending" : "Judgment unavailable"}`), 0, 0);
        const text = display(literal, expanded ? 20_000 : 2_000);
        if (expanded) return new Block(theme, () => ({ tone, title: "System 1", body: new Text(text, 0, 0), expanded: true }));
        return new Text(theme.fg("dim", `   ↳ ${text}`), 0, 0);
      }
      if (expanded) {
        return new Block(theme, () => ({ tone: data.ok ? tone : "failed", title: "System 1", body: new Text(resultPresentation(data, true), 0, 0), expanded: true }));
      }
      return new Text(theme.fg("dim", `   ↳ ${resultSummary(data)}`) + expandHint(theme), 0, 0);
    },
    async execute(_id, input, signal, _onUpdate, ctx) {
      const data = await askSystem1(ctx.modelRegistry, DEFAULT_CLASSIFIER, input.state, input.questions, signal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data) }],
        details: data,
        // ClassifierUsage is structurally JSON data but its interface has no index signature.
        structuredContent: data as unknown as JsonValue,
        ...(!data.ok ? { isError: true } : {}),
        ...(data.usage ? { usage: data.usage } : {}),
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    stop();
    active = { ctx, id: ctx.sessionManager.getSessionId() };
    unsubscribeRuntime = subscribeSystem1Events(() => {
      if (active?.ctx.modelRegistry === ctx.modelRegistry) void refresh(active.ctx);
    }, ctx.modelRegistry);
    const manager = ctx.sessionManager;
    const id = manager.getSessionId();
    const owner = sessionGeneration;
    const current = () =>
      owner === sessionGeneration &&
      !!active &&
      active.ctx.sessionManager === manager &&
      active.id === id &&
      manager.getSessionId() === id;
    // Watch the directory, not the inode: atomic setting writes replace the file.
    try {
      const owned = watch(agentDir(), (_event, filename) => {
        if (!current() || (filename !== null && filename.toString() !== basename(system1Path()))) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = undefined;
          if (!current()) return;
          const setting = readSystem1Setting();
          if (setting.key !== settingKey) pi.events.emit(SYSTEM1_CHANGED, { external: true });
        }, 50);
      });
      watcher = owned;
      owned.on("error", () => {
        owned.close();
        if (watcher === owned) watcher = undefined;
      });
      owned.unref();
    } catch {
      // Read-per-request remains authoritative if the directory cannot be watched.
    }
    await refresh(ctx);
    // Start on the first configured backend that has local credentials and is not cooling
    // down. Nothing is probed; failover to the rest still happens per call.
    if (!current() || !state) return;
    const now = Date.now();
    const pick = state.candidates.find((c) => c.local !== "missing" && !(c.cooldownUntil && c.cooldownUntil > now));
    setSystem1SessionStart(ctx.modelRegistry, pick?.backend);
    if (pick && pick.backend !== state.waterfall[0] && ctx.hasUI)
      ctx.ui.notify(`System 1: starting on ${system1Label(pick.backend)}; ${system1Label(state.waterfall[0]!)} is not configured.`, "info");
    await refresh(ctx);
  });
  pi.on("session_tree", async (_event, ctx) => {
    generation++;
    dialogOpen = false;
    // The directory watch belongs to the session, not its selected tree branch.
    if (active) {
      active = { ctx, id: ctx.sessionManager.getSessionId() };
      unsubscribeRuntime?.();
      unsubscribeRuntime = subscribeSystem1Events(() => {
        if (active?.ctx.modelRegistry === ctx.modelRegistry) void refresh(active.ctx);
      }, ctx.modelRegistry);
      await refresh(ctx);
    }
  });
  pi.on("agent_settled", async (_event, ctx) => {
    if (active) await refresh(ctx);
  });
  pi.on("session_shutdown", stop);
}
