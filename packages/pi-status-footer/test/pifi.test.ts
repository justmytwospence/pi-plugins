import { describe, expect, it } from "vitest";
import statusFooter, {
  absorbStatuses,
  formatUsageStatus,
  SUBSCRIPTION_USAGE_STATUS_KEY,
} from "../src/index.ts";
import adapter, {
  type AdapterContext,
  parseUsageStatus,
  STATUS_KEY,
  TRACKER_ID,
} from "../src/pifi/adapter.ts";

function makeCtx(features: readonly string[] = ["adapter.trackers.v1", "ui.nodes.v2"]) {
  const store = new Map<string, unknown>();
  const contributions = new Map<string, unknown>();
  const ctx: AdapterContext = {
    features,
    state: {
      get: <T>(k: string) => store.get(k) as T | undefined,
      set: (k: string, v: unknown) => { store.set(k, v); },
      delete: (k: string) => { store.delete(k); },
      keys: () => [...store.keys()],
    },
    setContribution: (id: string, contribution: unknown) => {
      if (contribution === null) contributions.delete(id);
      else contributions.set(id, contribution);
    },
  };
  return { ctx, store, contributions };
}

describe("formatUsageStatus", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");

  it("formats Claude windows and extra usage, returning undefined when absent", () => {
    expect(formatUsageStatus({ provider: "anthropic", now })).toBeUndefined();
    expect(
      formatUsageStatus({
        provider: "anthropic",
        now,
        claude: {
          source: "Claude acct",
          updated: now,
          windows: [
            { label: "5h", used: 42.4, reset: now + 2 * 3600_000 + 10 * 60_000 },
            { label: "7d", used: 18, reset: now + 3 * 86400_000 + 4 * 3600_000 },
          ],
          extra: { enabled: true, used: 12, limit: 50 },
        },
      }),
    ).toBe("Claude · 5h 42% (resets 2h 10m) · 7d 18% (resets 3d 4h) · extra $12/$50");
  });

  it("formats Codex / Google / Muse provider usage rows", () => {
    expect(
      formatUsageStatus({
        provider: "openai-codex",
        now,
        providerUsage: [
          {
            provider: "openai-codex",
            source: "Codex account",
            state: "ready",
            observedAt: now,
            windows: [
              { label: "5h", used: 75, reset: now + 45 * 60_000 },
              { label: "7d", used: 20 },
            ],
          },
        ],
      }),
    ).toBe("Codex · 5h 75% (resets 45m) · 7d 20%");
  });
});

describe("absorbStatuses", () => {
  it("absorbs subscription-usage so TUI footer notices never duplicate it", () => {
    const res = absorbStatuses(
      new Map([
        [SUBSCRIPTION_USAGE_STATUS_KEY, "Claude · 5h 42% (resets 2h)"],
        ["other", "notice"],
      ]),
      { claudeRow: true },
    );
    expect(res.rest).toEqual(["notice"]);
  });
});

describe("status-footer PiFi adapter", () => {
  it("parses usage status and assigns ok, attention, and error tones", () => {
    expect(parseUsageStatus("Claude · 5h 42% (resets 2h) · 7d 18%")).toMatchObject({
      provider: "Claude",
      summary: "5h 42% · 7d 18%",
      maxUsedPct: 42,
      status: "ok",
    });
    expect(parseUsageStatus("Codex · 5h 78% · 7d 20%")).toMatchObject({
      provider: "Codex",
      status: "attention",
    });
    expect(parseUsageStatus("Claude · 5h 95% · 7d 50%")).toMatchObject({
      provider: "Claude",
      status: "error",
    });
    expect(parseUsageStatus("Codex · limit reached")).toMatchObject({
      provider: "Codex",
      status: "error",
    });
  });

  it("publishes a composer.tracker contribution on v2 hosts, restores it, and clears on undefined", () => {
    const { ctx, contributions } = makeCtx();
    expect(adapter.onStatus("other-key", "x", ctx)).toBe(false);
    expect(
      adapter.onStatus(STATUS_KEY, "Claude · 5h 75% (resets 1h 30m) · 7d 20%", ctx),
    ).toBe(true);
    expect(contributions.get(TRACKER_ID)).toEqual({
      placement: "composer.tracker",
      title: "Claude",
      node: {
        t: "rows",
        rows: [
          { title: "5h", status: "75% used", tone: "warning", meta: "resets 1h 30m" },
          { title: "7d", status: "20% used", tone: "muted" },
        ],
      },
      mobileFallback: "5h: 75% used (resets 1h 30m)\n7d: 20% used",
      tracker: { count: "5h 75% · 7d 20%", status: "attention" },
      order: 20,
    });

    // onRestore rebuilds from persisted state.
    contributions.clear();
    adapter.onRestore(ctx);
    expect(contributions.has(TRACKER_ID)).toBe(true);

    // Clearing status removes the contribution.
    expect(adapter.onStatus(STATUS_KEY, undefined, ctx)).toBe(true);
    expect(contributions.has(TRACKER_ID)).toBe(false);
  });

  it("lists each usage window as a row with its tone and reset", () => {
    const { ctx, contributions } = makeCtx();
    adapter.onStatus(STATUS_KEY, "Claude · week 50% (resets 4d 14h) · Fable 35% · extra $0", ctx);
    expect((contributions.get(TRACKER_ID) as any).node).toEqual({
      t: "rows",
      rows: [
        { title: "Week", status: "50% used", tone: "muted", meta: "resets 4d 14h" },
        { title: "Fable", status: "35% used", tone: "muted" },
        { title: "Extra usage", status: "$0" },
      ],
    });
    adapter.onStatus(STATUS_KEY, "Claude · week 92% (resets 1d)", ctx);
    expect((contributions.get(TRACKER_ID) as any).node.rows[0]).toMatchObject({ tone: "danger" });
  });

  it("leaves status generic on pre-v2 hosts without adapter.trackers.v1", () => {
    const { ctx, contributions } = makeCtx([]);
    expect(adapter.onStatus(STATUS_KEY, "Claude · 5h 42%", ctx)).toBe(false);
    expect(contributions.size).toBe(0);
  });

  it("runs lightweight usage-only mode in RPC without attaching a TUI footer", () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const pi = {
      on: (event: string, fn: (...args: any[]) => any) => handlers.set(event, fn),
      registerCommand: () => {},
      registerEntryRenderer: () => {},
      events: { on: () => {}, emit: () => {} },
      getCommands: () => [],
      getThinkingLevel: () => "medium",
      getSessionName: () => undefined,
    };
    statusFooter(pi as any);

    let setFooterCalls = 0;
    const statuses: Array<[string, string | undefined]> = [];
    const context = {
      mode: "rpc",
      cwd: "/tmp",
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      modelRegistry: {
        getApiKeyForProvider: async () => undefined,
        isUsingOAuth: () => false,
      },
      sessionManager: { getEntries: () => [] },
      ui: {
        setFooter: () => { setFooterCalls++; },
        setStatus: (k: string, v: string | undefined) => { statuses.push([k, v]); },
        setWorkingMessage: () => {},
      },
    };
    handlers.get("session_start")?.({}, context);
    expect(setFooterCalls).toBe(0);

    // Simulate Anthropic response headers arriving in RPC mode.
    const headers = {
      "anthropic-ratelimit-unified-5h-utilization": "0.42",
      "anthropic-ratelimit-unified-7d-utilization": "0.18",
    };
    handlers.get("after_provider_response")?.({ headers }, context);
    expect(statuses.at(-1)?.[0]).toBe(SUBSCRIPTION_USAGE_STATUS_KEY);
    expect(statuses.at(-1)?.[1]).toContain("Claude");
    expect(statuses.at(-1)?.[1]).toContain("5h 42%");
    expect(statuses.at(-1)?.[1]).toContain("week 18%");

    // Shutdown clears the status without touching setFooter.
    handlers.get("session_shutdown")?.({}, context);
    expect(setFooterCalls).toBe(0);
    expect(statuses.at(-1)).toEqual([SUBSCRIPTION_USAGE_STATUS_KEY, undefined]);
  });
});
