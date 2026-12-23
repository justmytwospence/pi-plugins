import { describe, expect, it, vi } from "vitest";
import statusFooter, {
  absorbStatuses,
  formatUsageStatus,
  usageState,
  SUBSCRIPTION_USAGE_STATUS_KEY,
} from "../src/index.ts";
import adapter, {
  type AdapterContext,
  parseUsageStatus,
  STATUS_KEY,
  TRACKER_ID,
  untilText,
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
      order: 60,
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
    const published: unknown[] = [];
    const pi = {
      on: (event: string, fn: (...args: any[]) => any) => handlers.set(event, fn),
      registerCommand: () => {},
      registerEntryRenderer: () => {},
      events: { on: () => {}, emit: (channel: string, data: unknown) => { if (channel === "pifi.state.v1") published.push(data); } },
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
    // The same reading goes out as structured state for PiFi, once.
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      key: SUBSCRIPTION_USAGE_STATUS_KEY,
      value: { provider: "Claude", providerId: "anthropic", source: "pi", windows: [{ label: "5h", key: "5h", usedPct: 42 }, { label: "week", key: "week", usedPct: 18 }] },
    });

    // A later reading with the same percentages is new evidence, but not a new status.
    const shown = statuses.length, later = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try { handlers.get("after_provider_response")?.({ headers }, context); } finally { clock.mockRestore(); }
    expect(statuses).toHaveLength(shown);
    expect(published).toHaveLength(2);
    expect((published[1] as any).value.windows.map((w: any) => w.observedAt)).toEqual([later, later]);

    // Shutdown clears the status without touching setFooter.
    handlers.get("session_shutdown")?.({}, context);
    expect(setFooterCalls).toBe(0);
    expect(statuses.at(-1)).toEqual([SUBSCRIPTION_USAGE_STATUS_KEY, undefined]);
    expect(published.at(-1)).toEqual({ key: SUBSCRIPTION_USAGE_STATUS_KEY, value: undefined });
  });
});

describe("usageState", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");

  it("mirrors formatUsageStatus for Claude and provider rows, and is undefined where it has nothing", () => {
    expect(usageState({ provider: "anthropic" })).toBeUndefined();
    expect(
      usageState({
        provider: "anthropic",
        claude: {
          source: "Claude acct",
          updated: now,
          windows: [{ label: "5h", used: 42.4, reset: now + 60_000 }, { label: "7d", used: 18 }],
          extra: { enabled: true, used: 12, limit: 50 },
        },
      }),
    ).toEqual({
      provider: "Claude",
      providerId: "anthropic",
      windows: [
        { label: "5h", usedPct: 42, usedPctExact: 42.4, resetAt: now + 60_000, observedAt: now },
        { label: "7d", usedPct: 18, usedPctExact: 18, observedAt: now },
      ],
      extra: { enabled: true, used: 12, limit: 50 },
    });
    expect(
      usageState({
        provider: "openai-codex",
        providerUsage: [
          { provider: "openai-codex", source: "Codex", state: "ready", observedAt: now, windows: [{ label: "5h", used: 75 }, { label: "x" } as any], access: { limitReached: true } } as any,
        ],
      }),
    ).toEqual({
      provider: "Codex",
      providerId: "openai-codex",
      source: "pi",
      windows: [{ label: "5h", usedPct: 75, usedPctExact: 75, observedAt: now }],
      limitReached: true,
    });
  });
});

describe("status-footer PiFi adapter, structured state", () => {
  const now = Date.now();
  const state = {
    provider: "Claude",
    windows: [
      { label: "week", usedPct: 50, resetAt: now + (4 * 24 + 14) * 3_600_000 + 30_000 },
      { label: "Fable", usedPct: 35 },
    ],
    extra: { enabled: true, used: 0 },
  };

  it("formats the time until a reset", () => {
    expect(untilText((4 * 24 + 14) * 3_600_000)).toBe("4d 14h");
    expect(untilText(3 * 86_400_000)).toBe("3d");
    expect(untilText(3_600_000 + 20 * 60_000)).toBe("1h 20m");
    expect(untilText(7 * 60_000)).toBe("7m");
    expect(untilText(10_000)).toBe("soon");
    expect(untilText(-5)).toBe("soon");
  });

  it("renders the rows from the structured value, with the reset from resetAt", () => {
    const { ctx, contributions } = makeCtx();
    adapter.onPluginState(STATUS_KEY, state, ctx);
    expect((contributions.get(TRACKER_ID) as any).node).toEqual({
      t: "rows",
      rows: [
        { title: "Week", status: "50% used", tone: "muted", meta: "resets in 4d 14h" },
        { title: "Fable", status: "35% used", tone: "muted" },
        { title: "Extra usage", status: "$0" },
      ],
    });
    expect(contributions.get(TRACKER_ID)).toMatchObject({ title: "Claude", tracker: { count: "week 50% · Fable 35%", status: "ok" } });
    adapter.onPluginState(STATUS_KEY, { provider: "Codex", windows: [], limitReached: true }, ctx);
    expect(contributions.get(TRACKER_ID)).toMatchObject({ title: "Codex", tracker: { status: "error" } });
    adapter.onPluginState(STATUS_KEY, { provider: "Claude", windows: [{ label: "5h", usedPct: 92 }], extra: { enabled: true, capReached: true } }, ctx);
    expect((contributions.get(TRACKER_ID) as any).node.rows).toEqual([
      { title: "5h", status: "92% used", tone: "danger" },
      { title: "Extra usage", status: "capped", tone: "danger" },
    ]);
  });

  it("prefers structured state over status text, while onStatus still claims the key", () => {
    const { ctx, contributions } = makeCtx();
    adapter.onPluginState(STATUS_KEY, state, ctx);
    expect(adapter.onStatus(STATUS_KEY, "Claude · 5h 10%", ctx)).toBe(true);
    expect((contributions.get(TRACKER_ID) as any).node.rows[0].title).toBe("Week");
    adapter.onPluginState(STATUS_KEY, undefined, ctx);
    expect((contributions.get(TRACKER_ID) as any).node.rows[0].title).toBe("5h");
    adapter.onStatus(STATUS_KEY, undefined, ctx);
    expect(contributions.has(TRACKER_ID)).toBe(false);
  });

  it("ignores malformed values and other keys, and keeps the status fallback", () => {
    const { ctx, contributions } = makeCtx();
    for (const bad of [null, 3, "Claude", [], {}, { provider: "", windows: [] }, { provider: "C", windows: "x" }, { provider: "C", windows: [{ label: "5h" }] },
      { provider: "C", windows: [{ label: "5h", usedPct: "9" }] }, { provider: "C", windows: [{ label: "5h", usedPct: 9, resetAt: "soon" }] },
      { provider: "C", windows: [], extra: 3 }, { provider: "C", windows: [] }]) {
      expect(() => adapter.onPluginState(STATUS_KEY, bad, ctx)).not.toThrow();
    }
    adapter.onPluginState("other", state, ctx);
    expect(contributions.has(TRACKER_ID)).toBe(false);
    adapter.onStatus(STATUS_KEY, "Claude · 5h 42% (resets 2h)", ctx);
    expect((contributions.get(TRACKER_ID) as any).node.rows[0]).toMatchObject({ title: "5h", meta: "resets 2h" });
  });
});

describe("status-footer PiFi adapter, quota windows", () => {
  const at = Date.now() - 90_000;
  const resetAt = at + 3_600_000;
  const window = { label: "5h", key: "5h", usedPct: 42, usedPctExact: 42.4, observedAt: at, resetAt };
  const week = { label: "week", key: "week", usedPct: 18, observedAt: at };
  const state = { provider: "Codex", providerId: "openai-codex", source: "pi", accountKey: "a".repeat(64), windows: [window, week] };
  const v2 = ["adapter.trackers.v1", "ui.nodes.v2"];
  const contribution = (value: unknown, features: readonly string[] = [...v2, "quota.windows.v1"]) => {
    const { ctx, contributions } = makeCtx(features);
    adapter.onPluginState(STATUS_KEY, value, ctx);
    return contributions.get(TRACKER_ID) as any;
  };
  const quota = (value: unknown) => contribution(value).tracker.quota;

  it("attaches the readings only where the host takes them, changing nothing else", () => {
    const withQuota = contribution(state);
    expect(withQuota.tracker.quota).toEqual({
      provider: "openai-codex",
      source: "pi",
      accountKey: "a".repeat(64),
      windows: [
        { key: "5h", label: "5h", usedPct: 42.4, observedAt: at, resetAt },
        { key: "week", label: "week", usedPct: 18, observedAt: at },
      ],
    });
    const without = contribution(state, v2);
    expect("quota" in without.tracker).toBe(false);
    const { quota: _, ...tracker } = withQuota.tracker;
    expect({ ...withQuota, tracker }).toEqual(without);
  });

  it("keeps the original observation time when it draws again", () => {
    const { ctx, contributions } = makeCtx([...v2, "quota.windows.v1"]);
    adapter.onPluginState(STATUS_KEY, state, ctx);
    const clock = vi.spyOn(Date, "now").mockReturnValue(at + 1_800_000);
    try { adapter.onRestore(ctx); } finally { clock.mockRestore(); }
    expect((contributions.get(TRACKER_ID) as any).tracker.quota.windows[0].observedAt).toBe(at);
  });

  it("makes up no readings from the status text or an older plugin's state", () => {
    const { ctx, contributions } = makeCtx([...v2, "quota.windows.v1"]);
    adapter.onStatus(STATUS_KEY, "Claude · 5h 42% (resets 2h)", ctx);
    expect("quota" in (contributions.get(TRACKER_ID) as any).tracker).toBe(false);
    expect(quota({ provider: "Claude", windows: [{ label: "5h", usedPct: 42, resetAt }] })).toBeUndefined();
  });

  it("leaves out malformed windows, and the quota when none is left", () => {
    for (const bad of [{ key: undefined }, { key: "" }, { key: "k".repeat(81) }, { label: "l".repeat(81) }, { observedAt: undefined },
      { observedAt: at + 0.5 }, { observedAt: "now" }, { observedAt: 0 }, { resetAt: resetAt + 0.5 }, { usedPctExact: 101 }, { usedPctExact: -1 },
      { usedPctExact: "42" }]) {
      const rows = contribution({ ...state, windows: [{ ...window, ...bad }, week] });
      expect(rows.node.rows).toHaveLength(2);
      expect(rows.tracker.quota.windows.map((w: any) => w.key), JSON.stringify(bad)).toEqual(["week"]);
      expect(quota({ ...state, windows: [{ ...window, ...bad }] })).toBeUndefined();
    }
  });

  it("drops the quota, not the tracker, when it cannot say whose it is", () => {
    for (const bad of [{ providerId: undefined }, { providerId: "Open AI" }, { source: undefined }, { source: "" }, { source: "s".repeat(41) },
      { accountKey: "A".repeat(64) }, { accountKey: "abc" }, { accountKey: null }]) {
      const rows = contribution({ ...state, ...bad });
      expect(rows.node.rows).toHaveLength(2);
      expect("quota" in rows.tracker, JSON.stringify(bad)).toBe(false);
    }
    expect("accountKey" in quota({ ...state, accountKey: undefined })).toBe(false);
  });

  it("sends at most 16 windows", () => {
    const windows = Array.from({ length: 20 }, (_, i) => ({ ...week, key: `w${i}` }));
    expect(quota({ ...state, windows }).windows).toHaveLength(16);
  });
});
