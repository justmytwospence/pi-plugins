import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters as plain } from "node:util";
import { test, vi } from "vitest";

const modules = fileURLToPath(new URL("../node_modules/@earendil-works/", import.meta.url));
const root = path.join(modules, "pi-coding-agent");
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tuiPath = path.join(modules, "pi-tui/dist/index.js");
const { createJiti } = await import(pathToFileURL(path.join(root, "dist/core/extensions/jiti-loader.js")));
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: { "@earendil-works/pi-tui": tuiPath } });
const mod = await jiti.import(entry);
const { familyTable } = await jiti.import(path.join(path.dirname(entry), "model-families.ts"));
const { visibleWidth, sliceByColumn } = await import(pathToFileURL(tuiPath));
const { getThemeByName } = await import(pathToFileURL(path.join(root, "dist/modes/interactive/theme/theme.js")));
const now = Date.parse("2026-09-23T12:00:00Z");
const theme = { fg: (_color, text) => text, bold: (text) => text };
const usage = (cost = 1) => ({ input: 100, output: 20, cacheRead: 300, cacheWrite: 100, cost: { total: cost } });
const fixture = () => ({
  cwd: "/home/me/dotfiles", model: "claude-opus-5-5", provider: "anthropic", thinking: "xhigh", oauth: true,
  queued: false, context: { tokens: 56_000, contextWindow: 200_000, percent: 28 },
  totals: { input: 23000, output: 1500, cacheRead: 90000, cacheWrite: 400, cost: 1.24, compactions: 1, started: now - 80 * 60_000 },
  cacheHit: 94, git: { branch: "main", upstream: "origin/main", project: "dotfiles", staged: 0, unstaged: 2, changed: 3, untracked: 1, conflicts: 0, ahead: 2, behind: 0, added: 25, removed: 4 },
  quotas: [{ source: "Claude acct", updated: now, windows: [
    { label: "5h", used: 32, reset: now + 134 * 60_000 },
    { label: "week", used: 41, reset: now + 3 * 86400_000 },
    { label: "Fable", used: 68, reset: now + 3 * 86400_000 },
  ], extra: { enabled: false } }], statuses: [], now,
});

test("counts every recorded usage source without double counting", () => {
  const entries = [
    { type: "message", timestamp: new Date(now - 60_000).toISOString(), message: { role: "assistant", usage: usage(1) } },
    { type: "message", message: { role: "toolResult", usage: usage(2) } },
    { type: "usage", usage: usage(3) },
    { type: "compaction", usage: usage(4) },
    { type: "branch_summary", usage: usage(5) },
    { type: "message", message: { role: "user", usage: usage(999) } },
    { type: "custom", usage: usage(999) },
    { type: "message", message: { role: "assistant", usage: { input: NaN, output: -2, cost: { total: Infinity } } } },
  ];
  assert.deepEqual(mod.collectTotals(entries, now), { input: 500, output: 100, cacheRead: 1500, cacheWrite: 500, cost: 15, compactions: 1, started: now - 60_000 });
});

test("cache hit includes cache writes in denominator and respects branch/model", () => {
  const message = { role: "assistant", provider: "anthropic", model: "test", usage: usage() };
  assert.equal(mod.latestCacheHit([{ message }], "anthropic", "test"), 60);
  assert.equal(mod.latestCacheHit([{ message }], "openai-codex", "test"), undefined);
  assert.equal(mod.latestCacheHit([{ message }], "anthropic", "different"), undefined);
  assert.equal(mod.latestCacheHit([{ message }, { message: { ...message, usage: {} } }], "anthropic", "test"), 60);
});

test("Claude percentages are never heuristically multiplied, and scoped limits are generic", () => {
  const parsed = mod.parseClaudeQuota({
    five_hour: { utilization: 0.5, resets_at: "2026-09-23T14:00:00.488018+00:00" },
    limits: [
      { kind: "weekly_all", percent: 52 },
      { kind: "weekly_scoped", percent: 74, resets_at: "2026-09-30T14:00:00Z", scope: { model: { display_name: "Fable" } } },
      { kind: "weekly_scoped", percent: 6, resets_at: "2026-09-30T14:00:00Z", scope: { model: { display_name: "Future model" } } },
    ],
    spend: { enabled: false, used: { amount_minor: 15421, exponent: 2, currency: "USD" }, limit: { amount_minor: 15000, exponent: 2 } },
  }, now);
  assert.deepEqual(parsed.windows.map((w) => [w.label, w.used]), [["5h", 0.5], ["week", 52], ["Fable", 74], ["Future model", 6]]);
  assert.equal(parsed.windows[0].reset, Date.parse("2026-09-23T14:00:00.488018+00:00"));
  assert.deepEqual(parsed.extra, { enabled: false, used: 154.21, limit: 150, currency: "USD" });
  assert.deepEqual(mod.parseClaudeQuota({ five_hour: { utilization: 0.5 }, limits: [
    { kind: "weekly_scoped", percent: "bad", scope: {} }] }, now).windows, [],
    "a malformed applicable scope invalidates all windows instead of silently disappearing");
  assert.deepEqual(mod.parseClaudeQuota(null, now).windows, []);
  assert.deepEqual(mod.parseClaudeQuota({ five_hour: { utilization: -1 } }, now).windows, []);
  assert.deepEqual(mod.parseClaudeQuota({ seven_day_opus: { utilization: 96, resets_at: "2026-09-30T14:00:00Z" } }, now).windows,
    [{ label: "Opus", used: 96, reset: Date.parse("2026-09-30T14:00:00Z"), quotaId: "model:Opus:week" }]);
});

test("Codex headers support case, windows, reset epochs and durations, and missing data", () => {
  const quota = mod.parseCodexHeaders({
    "X-Codex-Primary-Used-Percent": "12.5", "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-after-seconds": "600", "x-codex-secondary-used-percent": "0",
    "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": `${now / 1000 + 3600}`,
  }, now);
  assert.deepEqual(quota.windows, [{ label: "5h", used: 12.5, reset: now + 600_000, quotaId: "5h" }, { label: "week", used: 0, reset: now + 3600_000, quotaId: "week" }]);
  assert.equal(mod.parseCodexHeaders({}, now), undefined);
  assert.equal(mod.parseCodexHeaders({ "x-codex-primary-used-percent": "" }, now), undefined);
  assert.equal(mod.parseCodexHeaders({ "x-codex-primary-used-percent": "NaN" }, now), undefined);
});

test("Claude limit headers are fractions with epoch-second resets, and update cached windows", () => {
  const quota = mod.parseClaudeHeaders({
    "Anthropic-Ratelimit-Unified-5h-Utilization": "0.125", "anthropic-ratelimit-unified-5h-reset": `${now / 1000 + 600}`,
    "anthropic-ratelimit-unified-7d-utilization": "0.94", "anthropic-ratelimit-unified-status": "allowed",
  }, now);
  assert.equal(quota.source, "Claude acct");
  assert.deepEqual(quota.windows, [{ label: "5h", used: 12.5, reset: now + 600_000, quotaId: "5h" }, { label: "week", used: 94, reset: undefined, quotaId: "week" }]);
  assert.equal(mod.parseClaudeHeaders({}, now), undefined);
  assert.equal(mod.parseClaudeHeaders({ "anthropic-ratelimit-unified-5h-utilization": "" }, now), undefined);
  assert.equal(mod.parseClaudeHeaders({ "anthropic-ratelimit-unified-5h-utilization": "-1" }, now), undefined);
  const cached = mod.parseClaudeQuota({ five_hour: { utilization: 80 }, limits: [
    { kind: "weekly_scoped", percent: 74, resets_at: "2026-09-30T14:00:00Z", scope: { model: { display_name: "Fable" } } }] }, now - 60_000);
  const merged = mod.mergeQuota(cached, quota);
  assert.deepEqual(merged.windows.map((w) => [w.label, w.used]), [["5h", 12.5], ["Fable", 74], ["week", 94]]);
  assert.equal(merged.updated, now);
  assert.equal(merged.windows.find((window) => window.label === "Fable").observedAt, now - 60_000);
});

// Shape of ChatGPT's GET /backend-api/wham/usage (identity fields omitted).
const codexUsage = (used = 25, at = now) => ({
  plan_type: "prolite",
  rate_limit: { allowed: true, limit_reached: false, secondary_window: null,
    primary_window: { used_percent: used, limit_window_seconds: 604800, reset_after_seconds: 515799, reset_at: at / 1000 + 86400 } },
  additional_rate_limits: [{ limit_name: "gpt-reserve", metered_feature: "base_model_inference",
    rate_limit: { secondary_window: null, primary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: at / 1000 + 7200 } } }],
  credits: { has_credits: false, balance: "0" },
});
const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

test("Codex usage endpoint: plan windows and named pools, percent points, epoch resets", () => {
  const quota = mod.parseCodexUsage(codexUsage(), now);
  assert.equal(quota.source, "Codex acct");
  assert.deepEqual(quota.windows, [
    { label: "week", used: 25, reset: now + 86400_000, quotaId: "week" },
    { label: "gpt-reserve", used: 0, reset: now + 7200_000, quotaId: "pool:gpt-reserve:week" },
  ]);
  const both = mod.parseCodexUsage({ rate_limit: {
    primary_window: { used_percent: 0.5, limit_window_seconds: 18000, reset_after_seconds: 60 },
    secondary_window: { used_percent: 64, limit_window_seconds: 604800 } } }, now);
  assert.deepEqual(both.windows, [{ label: "5h", used: 0.5, reset: now + 60_000, quotaId: "5h" }, { label: "week", used: 64, reset: undefined, quotaId: "week" }]);
  assert.deepEqual(mod.parseCodexUsage(null, now).windows, []);
  assert.deepEqual(mod.parseCodexUsage({ rate_limit: { primary_window: { used_percent: "bad" } } }, now).windows, []);
  assert.equal(mod.codexWindowLabel(86400, "x"), "1d");
  assert.equal(mod.codexWindowLabel(undefined, "primary"), "primary");
});

test("Codex account id comes from Pi's token claim; header snapshots keep named pools", () => {
  assert.equal(mod.codexAccountId(jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })), "acct-1");
  assert.equal(mod.codexAccountId(jwt({})), undefined);
  assert.equal(mod.codexAccountId("sk-not-a-jwt"), undefined);
  const base = mod.parseCodexUsage(codexUsage(), now - 60_000);
  const merged = mod.mergeQuota(base, mod.parseCodexHeaders({
    "x-codex-primary-used-percent": "30", "x-codex-primary-window-minutes": "10080" }, now));
  assert.deepEqual(merged.windows.map((w) => [w.label, w.used]), [["week", 30], ["gpt-reserve", 0]]);
  assert.equal(merged.updated, now);
});

test("Codex's streamed rate-limit event reads like the usage endpoint", () => {
  // Shape observed on Pi's WebSocket transport (credits/promo trimmed).
  const event = { type: "codex.rate_limits", plan_type: "prolite", rate_limits: { allowed: true, limit_reached: false,
    primary: { used_percent: 46, window_minutes: 10080, reset_after_seconds: 476905, reset_at: now / 1000 + 86400 }, secondary: null },
    additional_rate_limits: null };
  const quota = mod.parseCodexUsage(mod.codexRateLimitsEvent(event), now);
  assert.deepEqual(quota.windows, [{ label: "week", used: 46, reset: now + 86400_000, quotaId: "week" }]);
  const pools = mod.parseCodexUsage(mod.codexRateLimitsEvent({ ...event, additional_rate_limits: [{ limit_name: "gpt-reserve",
    rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 604800 } } }] }), now);
  assert.deepEqual(pools.windows.map((w) => [w.label, w.used]), [["week", 46], ["gpt-reserve", 3]]);
  assert.equal(mod.codexRateLimitsEvent({ type: "response.created" }), undefined);
  assert.deepEqual(mod.parseCodexUsage(mod.codexRateLimitsEvent({ type: "codex.rate_limits" }), now).windows, []);
});

test("Git parser distinguishes staged, unstaged, untracked, conflicts and rename paths", () => {
  const result = mod.parseGitStatus([
    "# branch.oid aabbccddeeff", "# branch.head feat/test", "# branch.upstream origin/feat/test", "# branch.ab +2 -3",
    "1 MM N... 100644 100644 100644 aabbccd aabbccd file", "? untracked\nfile",
    "2 R. N... 100644 100644 100644 aabbccd aabbccd R100 renamed", "? this-is-a-rename-source-not-an-untracked-file",
    "u UU N... 100644 100644 100644 100644 aabbccd aabbccd aabbccd conflict", "",
  ].join("\0"));
  assert.deepEqual(result, { branch: "feat/test", upstream: "origin/feat/test", staged: 2, unstaged: 1, changed: 4, untracked: 1, conflicts: 1, ahead: 2, behind: 3, added: 0, removed: 0 });
  assert.equal(mod.parseGitStatus("# branch.oid aabbccddeeff\0# branch.head (detached)\0").branch, "detached:aabbccd");
  assert.equal(mod.parseGitStatus("# branch.oid (initial)\0# branch.head main\0").branch, "main");
});

test("real Git porcelain output parses, including an unborn repository", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-git-"));
  try {
    execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
    await writeFile(path.join(dir, "new.txt"), "hello");
    const result = mod.parseGitStatus(execFileSync("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"], { cwd: dir, encoding: "utf8" }));
    assert.equal(result.branch, "main"); assert.equal(result.untracked, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("all widths 1..240 fit in both real Pi themes, including ANSI and wide Unicode", () => {
  for (const name of ["light", "dark"]) {
    const paint = getThemeByName(name);
    const s = fixture();
    s.git.project = "日本語のproject";
    s.git.branch = "feature/a-very-long-branch-name-that-must-shrink";
    s.statuses = [paint.fg("warning", "PLAN mode: review before writing"), "background: long-task-running", "診断: 問題なし"];
    for (let width = 1; width <= 240; width++) {
      const rows = mod.renderFooter(s, width, paint);
      for (const row of rows) {
        assert.ok(visibleWidth(row) <= width, `${name} width ${width}: ${plain(row)}`);
        assert.ok(!row.includes("\n"));
      }
    }
  }
});

test("narrow layout protects model, context and the most-used quota", () => {
  const s = fixture();
  s.quotas[0].windows[2].used = 99;
  s.quotas[0].windows[2].reset = now + 86400_000;
  const rows = mod.renderFooter(s, 40, theme);
  assert.match(rows[1], /opus-5\.5/);
  assert.match(rows[2], /Context\s+28%/);
  assert.match(rows[3], /Claude/);
  assert.match(rows[3], /Fable 99%/);
  assert.doesNotMatch(rows.join("\n"), /diff|compact/);
});

test("git status uses minimal suffix and hides zero terms", () => {
  const s = fixture();
  s.git = { ...s.git, branch: "feat/x", worktree: true, changed: 5, conflicts: 2, ahead: 1, behind: 3 };
  assert.match(plain(mod.renderFooter(s, 160, theme)[0]), /dotfiles · \ue725 feat\/x \* ↑1 ↓3 !/);
  s.git = { ...s.git, worktree: false, conflicts: 0, staged: 0, unstaged: 0, changed: 0, untracked: 0, ahead: 0, behind: 0 };
  assert.match(plain(mod.renderFooter(s, 160, theme)[0]), /dotfiles · \ue725 feat\/x$/);
  s.git.upstream = undefined;
  assert.match(mod.renderFooter(s, 160, theme)[0], /feat\/x$/);
  s.git.changed = 2; s.git.conflicts = 1;
  assert.match(mod.renderFooter(s, 160, theme)[0], /feat\/x \* !/);
  s.git.unavailable = true;
  assert.match(mod.renderFooter(s, 160, theme)[0], /!/);
  assert.doesNotMatch(mod.renderFooter(s, 160, theme)[0], /no upstream|changed|conflict|wt /);
});

test("minimal Git suffix covers each dirty dimension, quiet tracking and unreadable identity", () => {
  const s = fixture();
  const clean = { ...s.git, changed: 0, staged: 0, unstaged: 0, untracked: 0,
    conflicts: 0, ahead: 0, behind: 0 };
  const cases = [
    [{}, "main"], [{ worktree: true }, "main"],
    [{ upstream: undefined }, "main"], [{ upstreamMissing: true }, "main"],
    [{ staged: 1 }, "main *"], [{ unstaged: 1 }, "main *"],
    [{ untracked: 1 }, "main *"], [{ changed: 1 }, "main *"],
    [{ conflicts: 1 }, "main * !"],
    [{ conflicts: 2, ahead: 2, behind: 3 }, "main * ↑2 ↓3 !"],
    [{ ahead: 2 }, "main ↑2"], [{ behind: 3 }, "main ↓3"],
    [{ operation: true }, "main !"],
    [{ operation: true, conflicts: 1, ahead: 2, behind: 1 }, "main * ↑2 ↓1 !"],
    [{ operation: true, unavailable: true }, "main !"],
    [{ unavailable: true }, "main !"],
    [{ branch: undefined, unavailable: true }, "!"],
    [{ branch: "detached:aabbccd", untracked: 1 }, "detached:aabbccd *"],
  ];
  for (const [state, expected] of cases) {
    s.git = { ...clean, ...state };
    const row = plain(mod.renderFooter(s, 160, theme)[0]);
    assert.ok(row.includes(`dotfiles · ${s.git.branch ? "\ue725 " : ""}${expected}`), row);
    assert.doesNotMatch(row, /changed|conflicts|staged|untracked|upstream|wt /);
    for (const width of [20, 40, 80, 160]) {
      const rows = mod.renderFooter(s, width, theme);
      assert.equal(rows.length, mod.renderFooter(s, 160, theme).length);
      assert.ok(rows.every((line) => visibleWidth(line) <= width));
    }
  }
});

test("wide layout uses explicit labels without reintroducing secondary metrics", () => {
  const rows = mod.renderFooter(fixture(), 160, theme);
  assert.match(rows[0], /^ \uf07b  dotfiles · \ue725 main \* ↑2$/);
  assert.match(rows[1], /^ \u{f06a9}  opus-5\.5 · \uee9c reasoning xhigh$/u);
  assert.match(rows[2], /Context\s+28% used [━─]{8}/);
  assert.doesNotMatch(rows[2], /cost/);
  assert.doesNotMatch(rows.slice(0, 3).join("\n"), /cache|OAuth|diff|compact|56k\/200k/);
  assert.match(rows[3], /5h 32% used/);
  assert.doesNotMatch(rows[3], /extra off/);
});

test("footer uses natural spacing and a consistent inset without label columns", () => {
  const s = fixture();
  s.borderGauge = true;
  s.quotas = [
    { source: "Claude acct", updated: now, windows: [{ label: "5h", used: 32 }] },
    { source: "Codex acct", updated: now, windows: [{ label: "week", used: 41 }] },
  ];
  s.statuses = ["PLAN mode"];
  const rows = mod.renderFooter(s, 160, theme);
  assert.equal(rows[0], " \uf07b  dotfiles · \ue725 main * ↑2");
  assert.equal(rows[1], " \u{f06a9}  opus-5.5 · \uee9c reasoning xhigh");
  assert.equal(rows[2], " \uf0e4  Context 28% used");
  assert.equal(rows[3], " \uf0f3  PLAN mode");
  assert.equal(rows[4], " \uf252  Claude 5h 32% used");
  assert.equal(rows[5], " \uf252  Codex week 41% used");
  // Two cells after the leading icon, single spaces elsewhere.
  assert.ok(rows.every((row) => !/ {2}/.test(row.slice(4))));
  assert.ok(rows.every((row) => row.startsWith(" ") && !row.endsWith(" ")));
  // Padding is cosmetic, never a reason to lose context on small terminals.
  assert.match(mod.renderFooter(s, 20, theme)[2], /^\uf0e4  Context 28% used$/);
});

test("footer lines share separators, concise labels and unparenthesized qualifiers", () => {
  const s = fixture();
  s.borderGauge = true;
  s.statuses = mod.absorbStatuses(new Map([["tool-gate", "gate: 0 auto · 0 pushed back · 0 asked"]]), { claudeRow: false }).rest;
  s.quotas = [{ source: "Codex acct", updated: now, windows: [{ label: "week", used: 39, reset: now + 86400_000 }] }];
  const rows = mod.renderFooter(s, 160, theme);
  assert.equal(rows[1], " \u{f06a9}  opus-5.5 · \uee9c reasoning xhigh");
  assert.equal(rows[2], " \uf0e4  Context 28% used");
  assert.equal(rows[3], " \uf510  Gate 0 auto · 0 pushed back · 0 asked");
  assert.equal(rows[4], " \uf252  Codex week 39% used · resets in 1d0h");
  assert.deepEqual(mod.absorbStatuses(new Map([["tool-gate", "gate: off"]]), { claudeRow: false }).rest, ["Gate off"]);
  assert.deepEqual(mod.absorbStatuses(new Map([["tool-gate", "gate: new format"]]), { claudeRow: false }).rest, ["gate: new format"]);
});

test("dashboard hierarchy accents sections and quiets countdowns, not alerts", () => {
  const calls = [];
  const paint = { fg: (color, value) => { calls.push([color, value]); return value; }, bold: (value) => value };
  const s = fixture();
  s.quotas[0].windows[0].used = 95;
  s.cache = "cold";
  mod.renderFooter(s, 160, paint);
  for (const pair of [["muted", "Context"], ["muted", "Claude"], ["muted", "main"], ["muted", "5h"],
    ["dim", " used"], ["dim", "resets in 2h14m"], ["error", "95%"], ["warning", "cold"]]) {
    assert.ok(calls.some(([color, value]) => color === pair[0] && value === pair[1]), pair.join(": "));
  }
});

test("semantic colors distinguish thinking, healthy readings, cache and service states", () => {
  const calls = [];
  const paint = { fg: (color, value) => { calls.push([color, value]); return value; }, bold: (value) => value };
  const s = fixture();
  s.cache = "4:12";
  s.bg = [
    { kind: "service", name: "vite", state: "ready", kept: false },
    { kind: "service", name: "api", state: "starting", kept: false },
  ];
  mod.renderFooter(s, 160, paint);
  for (const [color, value] of [["thinkingXhigh", "xhigh"], ["muted", "28%"],
    ["muted", "32%"], ["success", "4:12"], ["success", "ready"], ["warning", "starting"]]) {
    assert.ok(calls.some(([c, v]) => c === color && v === value), `${color}: ${value}`);
  }
  for (const [level, color] of [["off", "thinkingOff"], ["minimal", "thinkingMinimal"],
    ["low", "thinkingLow"], ["medium", "thinkingMedium"], ["high", "thinkingHigh"],
    ["max", "thinkingMax"], ["future", "muted"]]) {
    calls.length = 0;
    s.thinking = level;
    mod.renderFooter(s, 160, paint);
    assert.ok(calls.some(([c, v]) => c === color && v === level));
  }
});

test("quota rows stay text-only at every width and mute stale readings", () => {
  const s = fixture();
  s.borderGauge = true;
  s.quotas[0].windows = [{ label: "5h", used: 75 }];
  assert.match(mod.renderFooter(s, 120, theme)[3], /75% used/);
  assert.doesNotMatch(mod.renderFooter(s, 120, theme)[3], /[━─]/);
  assert.doesNotMatch(mod.renderFooter(s, 80, theme)[3], /[━─]/);
  s.quotas[0].updated = now - 11 * 60_000;
  const calls = [];
  const paint = { fg: (c, v) => { calls.push([c, v]); return v; }, bold: (v) => v };
  assert.doesNotMatch(mod.renderFooter(s, 120, paint)[3], /[━─]/);
  assert.ok(calls.some(([c, v]) => c === "muted" && v === "75%"));
});

test("natural labels preserve wide characters and fit long names", () => {
  const s = fixture();
  s.quotas[0].source = "日本語 acct";
  const rows = mod.renderFooter(s, 160, theme);
  assert.match(rows[3], /^ \uf252  日本語 acct 5h/);
  s.quotas[0].source = "a very long account label that must shrink";
  s.statuses = ["診断: 問題なし ".repeat(20)];
  for (let width = 1; width <= 240; width++) {
    assert.ok(mod.renderFooter(s, width, theme).every((row) => visibleWidth(row) <= width));
  }
});

test("medium layout retains the labeled context gauge without cost", () => {
  const row = mod.renderFooter(fixture(), 80, theme)[2];
  assert.match(row, /Context\s+28% used [━─]{8}/);
  assert.doesNotMatch(row, /cost/);
});

test("unknown context and quota do not become zero; stale/reset-due limits remain labeled", () => {
  const s = fixture();
  s.context = { tokens: null, percent: null, contextWindow: 200_000 };
  s.cacheHit = undefined;
  s.quotas[0].updated = now - 20 * 60_000;
  assert.match(mod.renderFooter(s, 120, theme)[2], /Context\s+unknown/);
  assert.doesNotMatch(mod.renderFooter(s, 120, theme)[2], /Context\s+0%/);
  assert.match(mod.renderFooter(s, 60, theme)[3], /stale/);
  s.quotas[0].updated = now;
  s.quotas[0].windows[0].reset = now - 1;
  assert.match(mod.renderFooter(s, 160, theme)[3], /reset due/);
  assert.equal((mod.renderFooter(s, 160, theme)[3].match(/reset due/g) ?? []).length, 1);
  assert.match(mod.renderFooter(s, 40, theme)[3], /reset due/);
  s.quotas = []; s.unavailableQuota = "Codex acct";
  assert.match(mod.renderFooter(s, 80, theme)[3], /Codex\s+limits unavailable/);
});

test("extension statuses wrap without losing notices or ANSI, no duplicate task UI", () => {
  const s = fixture();
  s.statuses = ["\x1b[31mPLAN mode\x1b[0m", "background task FAILED", "stash saved", "long\nstatus\ttext"];
  const rows = mod.renderFooter(s, 30, theme);
  const text = rows.slice(3).map(plain).join(" ");
  for (const word of ["PLAN", "FAILED", "stash", "status"]) assert.ok(text.includes(word));
  assert.ok(rows.slice(3).join("").includes("\x1b[31m"));
});

test("companion extension statuses fold into their rows, and degrade when absent or reshaped", () => {
  const statuses = new Map([
    ["lean-context", "lean: \u221212k tok"], ["cache-guard", "cache 4:12"],
    ["anthropic-billing", "extra usage x3"], ["tool-gate", "gate: 2 auto \u00b7 0 pushed back \u00b7 1 asked"], ["plan", "plan: A working (/plan)"],
  ]);
  const absorbed = mod.absorbStatuses(statuses, { claudeRow: true });
  assert.deepEqual(absorbed, { lean: "\u221212k tok", cache: "4:12", extraBilled: 3,
    rest: ["Plan A working · /plan", "Gate 2 auto \u00b7 0 pushed back \u00b7 1 asked"] });

  const s = { ...fixture(), thinking: "medium", statuses: absorbed.rest, lean: absorbed.lean, cache: absorbed.cache, extraBilled: 3 };
  const rows = mod.renderFooter(s, 200, theme).map(plain);
  assert.match(rows[1], /reasoning medium/);
  assert.match(rows[2], /Lean \u221212k tok/);
  assert.match(rows[2], /Cache 4:12/);
  for (const text of ["cache cold", "cache cold (model)", "cache cold?", "cache 1h05m", "cache ~4:12", "cache ~1h05m", "cache broken"]) {
    const reading = mod.absorbStatuses(new Map([["cache-guard", text]]), { claudeRow: false });
    assert.equal(reading.cache, text.slice(6));
    assert.deepEqual(reading.rest, [], "estimated cache clocks must not escape onto their own notice row");
    for (const width of [46, 120, 180]) {
      const rendered = mod.renderFooter({ ...fixture(), cache: reading.cache, statuses: reading.rest }, width, theme).map(plain);
      const cacheRows = rendered.filter(row => /Cache /.test(row));
      assert.ok(cacheRows.every(row => /Context /.test(row)), "Cache belongs only on Context");
      assert.ok(rendered.every(row => !/cache ~/.test(row)), "raw provider status must never become a separate row");
      if (width >= 120 && text.includes("~")) assert.ok(cacheRows.some(row => row.includes(text.slice(6))), "keep the estimated-clock qualifier");
    }
  }
  assert.deepEqual(mod.absorbStatuses(new Map([["cache-guard", "cache is weird"]]), { claudeRow: false }).rest, ["cache is weird"]);
  assert.match(rows.at(-1), /3 requests billed to extra usage/);
  assert.doesNotMatch(rows.join("\n"), /effort:|lean:|extra usage x3|cache-guard/);
  assert.match(rows[3], /^ \uf0f3  Plan A working.* \uf510 Gate /);
  // The model never drops for a companion's segment, and every row fits.
  for (let width = 1; width <= 160; width++) assert.ok(mod.renderFooter(s, width, theme).every((row) => visibleWidth(row) <= width));
  assert.match(plain(mod.renderFooter(s, 50, theme).at(-1)), /extra x3/);

  // Companions not installed (no statuses): the plain footer.
  const bare = mod.absorbStatuses(new Map(), { claudeRow: true });
  assert.deepEqual(bare, { rest: [] });
  const plainRows = mod.renderFooter({ ...fixture(), ...bare, statuses: bare.rest }, 200, theme).map(plain);
  assert.match(plainRows[1], /reasoning xhigh$/);
  assert.doesNotMatch(plainRows.join("\n"), /auto|lean|billed/);

  // No Claude limits row to attach to, or an unrecognized shape: keep the notice as-is.
  const fallback = mod.absorbStatuses(new Map([
    ["anthropic-billing", "extra usage x3"], ["auto-effort", "\x1b[33meffort: something new\x1b[0m"], ["lean-context", "trimmed"],
  ]), { claudeRow: false });
  assert.deepEqual(fallback, { rest: ["extra usage x3", "\x1b[33meffort: something new\x1b[0m", "trimmed"] });
});

test("a stashed prompt gets its own row under the editor, with a preview when readable", () => {
  const absorbed = mod.absorbStatuses(new Map([["prompt-stash", "\x1b[36mprompt stashed\x1b[0m"]]), { claudeRow: true });
  assert.deepEqual(absorbed, { stashed: true, rest: [] });
  const s = { ...fixture(), statuses: absorbed.rest, stash: { text: "refactor the quota poller\n\nso that it backs off\non 429" } };
  const rows = mod.renderFooter(s, 120, theme).map(plain);
  assert.equal(rows[0], ' \uf187  Stashed \u00b7 "refactor the quota poller" +2 lines \u00b7 ctrl+s to restore');
  assert.match(rows[1], /^ \uf07b  dotfiles/);
  assert.doesNotMatch(rows.join("\n"), /prompt stashed/);
  // Narrow: the preview shrinks, then goes, then the hint shortens; the label stays.
  assert.match(plain(mod.renderFooter(s, 60, theme)[0]), /^ \uf187  Stashed \u00b7 "refactor the [^"]*\u2026" \+2 lines \u00b7 ctrl\+s to restore$/);
  assert.equal(plain(mod.renderFooter(s, 20, theme)[0]), "\uf187  Stashed \u00b7 ctrl+s");
  // A long first line is only cut where the terminal runs out, not at a fixed cap.
  const long = "x".repeat(100);
  assert.equal(plain(mod.renderFooter({ ...s, stash: { text: long } }, 160, theme)[0]), ` \uf187  Stashed \u00b7 "${long}" \u00b7 ctrl+s to restore`);
  for (let width = 1; width <= 160; width++) assert.ok(mod.renderFooter(s, width, theme).every((row) => visibleWidth(row) <= width));
  // Several stashed: the count leads, the preview is the newest (what ctrl+s brings back).
  assert.equal(plain(mod.renderFooter({ ...s, stash: { text: "newest", count: 3 } }, 120, theme)[0]), ' \uf187  Stashed 3 \u00b7 "newest" \u00b7 ctrl+s to restore');
  assert.equal(plain(mod.renderFooter({ ...s, stash: { text: "only", count: 1 } }, 120, theme)[0]), ' \uf187  Stashed \u00b7 "only" \u00b7 ctrl+s to restore');
  // pi-stash's internals unreadable: still a row, just without the preview.
  assert.equal(plain(mod.renderFooter({ ...s, stash: {} }, 120, theme)[0]), " \uf187  Stashed \u00b7 ctrl+s to restore");
  // Unrecognized text from the stash extension stays in the status row.
  assert.deepEqual(mod.absorbStatuses(new Map([["prompt-stash", "2 prompts stashed"]]), { claudeRow: true }).rest, ["2 prompts stashed"]);
});

test("a pending reload leads the footer, above every other row", () => {
  const absorbed = mod.absorbStatuses(new Map([["reload-all", "reload pending: typing"], ["prompt-stash", "prompt stashed"]]), { claudeRow: true });
  assert.deepEqual(absorbed, { reload: { reason: "typing" }, stashed: true, rest: [] });
  assert.deepEqual(mod.absorbStatuses(new Map([["reload-all", "reload pending"]]), { claudeRow: true }), { reload: { reason: "" }, rest: [] });
  const s = { ...fixture(), statuses: absorbed.rest, reload: absorbed.reload, stash: {} };
  const rows = mod.renderFooter(s, 120, theme).map(plain);
  assert.equal(rows[0], " \uf021  Reload pending \u00b7 typing");
  assert.match(rows[1], /^ \uf187  Stashed/);
  assert.doesNotMatch(rows.slice(1).join("\n"), /reload pending/i);
  assert.equal(plain(mod.renderFooter({ ...fixture(), reload: { reason: "" } }, 120, theme)[0]), " \uf021  Reload pending");
  for (let width = 1; width <= 120; width++) assert.ok(mod.renderFooter(s, width, theme).every((row) => visibleWidth(row) <= width));
  // Unrecognized text from the reload extension stays in the status row.
  assert.deepEqual(mod.absorbStatuses(new Map([["reload-all", "reloading 3 sessions"]]), { claudeRow: true }).rest, ["reloading 3 sessions"]);
});

test("a waiting heads-up note gets its own row under the editor, filling the width", () => {
  const text = "Chose SQLite over Postgres without saying why";
  const absorbed = mod.absorbStatuses(new Map([["sidebar-headsup", `\u2726 heads up (3) \u00b7 tradeoff: ${text}`]]), { claudeRow: true });
  assert.deepEqual(absorbed, { headsUp: { kind: "tradeoff", text, more: 2 }, rest: [] });
  const actions = { "headsup.open": { key: "ctrl+'" } };
  const s = { ...fixture(), statuses: [], headsUp: absorbed.headsUp, actions };
  const rows = mod.renderFooter(s, 120, theme).map(plain);
  assert.match(rows[0], /^ \u2726  Heads up \+2 \u00b7 tradeoff \u00b7 "Chose SQLite over Postgres without saying why" \u00b7 ctrl\+' to read$/);
  assert.match(rows[1], /^ \uf07b  dotfiles/);
  const long = { ...s, headsUp: { ...absorbed.headsUp, text: "x".repeat(300) } };
  for (const width of [120, 180]) {
    const row = mod.renderFooter(long, width, theme)[0];
    assert.equal(visibleWidth(row), width - 1);
    assert.match(plain(row), /\u2026" \u00b7 ctrl\+' to read$/);
  }
  assert.match(plain(mod.renderFooter(long, 46, theme)[0]), /Heads up \+2/);
  for (let width = 1; width <= 200; width++) assert.ok(mod.renderFooter(long, width, theme).every((row) => visibleWidth(row) <= width));
  const both = mod.renderFooter({ ...s, stash: { text: "x" } }, 120, theme).map(plain);
  assert.match(both[0], /Stashed/);
  assert.match(both[1], /Heads up/);
  const noAction = mod.layoutFooter({ ...s, actions: undefined }, 120, theme);
  assert.doesNotMatch(plain(noAction.lines[0]), /to read/);
  assert.deepEqual(noAction.hits.filter((h) => h.action === "headsup.open"), []);
  const hits = mod.layoutFooter(s, 120, theme).hits.filter((h) => h.action === "headsup.open" && h.row === 0);
  assert.ok(hits.length >= 3);
  assert.doesNotMatch(mod.renderFooter({ ...s, compact: true }, 120, theme).map(plain).join("\n"), /Heads up/);
  assert.deepEqual(mod.absorbStatuses(new Map([["sidebar-headsup", "something else"]]), { claudeRow: true }).rest, ["something else"]);
});

test("optional companions share label style and preserve meaningful qualifiers", () => {
  const absorbed = mod.absorbStatuses(new Map([
    ["plan", "plan: A working · B cut off (resume in /plan) (/plan)"],
    ["tool-gate", "gate: off"],
    ["marimo", "marimo: fit.py · disconnected"],
    ["bg", "bg: vite starting (kept) · lint ✗ · fmt ■"],
  ]), { claudeRow: false });
  assert.deepEqual(absorbed.rest, ["Plan A working · B cut off · resume in /plan · /plan", "Gate off"]);
  const s = { ...fixture(), borderGauge: true, ...absorbed, statuses: absorbed.rest, cache: "cold (model)" };
  const rows = mod.renderFooter(s, 200, theme);
  assert.equal(rows[2], " \uf0e4  Context 28% used · Cache cold · model changed");
  assert.equal(rows[3], " \uf02d  Marimo fit.py · disconnected");
  assert.equal(rows[4], " \uf085  Background vite starting kept · lint ✗ · fmt ■");
  assert.match(rows[5], /^ \uf0f3  Plan /);
  assert.match(mod.renderFooter({ ...s, cache: "cold?" }, 200, theme)[2], /Cache unknown/);
  assert.match(mod.renderFooter({ ...s, cache: "broken" }, 200, theme)[2], /Cache broken.*prefix changing/);
  assert.deepEqual(mod.absorbStatuses(new Map([["plan", "plan: new format"]]), { claudeRow: false }).rest, ["plan: new format"]);
  assert.deepEqual(mod.absorbStatuses(new Map([["third-party", "widget: Mixed CASE (keep me)"]]), { claudeRow: false }).rest, ["widget: Mixed CASE (keep me)"]);
});

test("all optional footer rows fit both themes at every width, alone and combined", () => {
  const companions = mod.absorbStatuses(new Map([
    ["lean-context", "lean: −12k tok"], ["cache-guard", "cache cold (model)"],
    ["anthropic-billing", "extra usage x3"], ["prompt-stash", "prompt stashed"],
    ["marimo", "marimo: 診断.py · running Data › Model fit (12s) · 2 queued · 1 error · also prep.py, plots.py"],
    ["bg", "bg: tests 2:14 · vite starting (kept) · lint ✗ · fmt ✓ · stopped ■ · +2"],
    ["plan", "plan: A asking you · B failed (/plan)"],
    ["tool-gate", "gate: 2 auto · 1 pushed back · 1 asked"],
    ["mcp", "\x1b[36m🔌 MCP: 5 connected\x1b[39m"],
    ["unknown", "診断: 問題なし (unchanged)"],
  ]), { claudeRow: true });
  const combined = { ...fixture(), ...companions, statuses: companions.rest, borderGauge: true,
    stash: { text: "review the optional components\nthen check terminal widths" },
    unavailableQuota: "Codex acct", phase: "error", queued: true, sessionName: "UI review",
  };
  combined.quotas[0].extra = { enabled: true, used: 12.5, limit: 50, currency: "USD" };
  combined.quotas[0].windows[0].reset = now - 1;
  const variants = [combined, ...["stash", "marimo", "bg", "cache", "lean", "extraBilled"].map((key) => ({ ...fixture(), [key]: combined[key] })),
    { ...fixture(), stash: {} },
    ...["4:12", "1h05m", "cold", "cold?", "broken"].map((cache) => ({ ...fixture(), cache })),
    ...["marimo: idle.py", "marimo: local.py · :2718", "marimo: remote.py · nb.example.com/lab · disconnected", "marimo: queued.py · 2 queued", "marimo: broken.py · 2 errors · not open", "marimo: older.py · +3 open", "marimo: /marimo to pick one"].map((text) => ({ ...fixture(), marimo: [mod.parseMarimoStatus(text)] })),
    { ...fixture(), bg: mod.parseBgStatus("bg: api up · vite ready · lint ✗") },
    { ...fixture(), pressure: mod.parsePressureStatus("pressure: cpu 97 ↑ hot · load 1.6 warn · mem warn · swap-in 40MB/s ok · top Google Chrome Helper (R…") },
    { ...fixture(), context: { percent: null, tokens: null, contextWindow: 200_000 }, quotas: [], unavailableQuota: "Claude acct" },
    { ...fixture(), quotas: [{ source: "Claude acct", updated: now, windows: [{ label: "named model pool", used: 99 }], extra: { enabled: true, used: 12.5, currency: "EUR" } }] },
  ];
  for (const name of ["light", "dark"]) {
    const paint = mod.liftAccent(getThemeByName(name));
    for (const s of variants) {
      for (let width = 1; width <= 240; width++) {
        const rows = mod.renderFooter(s, width, paint);
        assert.ok(rows.every((row) => visibleWidth(row) <= width), `${name}, width ${width}`);
        assert.ok(rows.every((row) => !/[\r\n\t]/.test(plain(row))));
      }
    }
    const text = mod.renderFooter(combined, 240, paint).map(plain).join("\n");
    for (const notice of ["Stashed", "Marimo", "Background", "lint ✗", "Plan", "Gate", "MCP", "reset due", "extra usage on", "3 requests billed", "limits unavailable"]) {
      assert.ok(text.includes(notice), notice);
    }
    assert.match(plain(mod.renderFooter(combined, 22, paint).find((row) => plain(row).startsWith("\uf085  Bg "))), /lint ✗/);
  }
  // An exhaustive CPU-bound width sweep (2 themes x 24 variants x 240 widths): give it room under load.
}, 30_000);

test("pi-bg's tasks get their own row under the context row", () => {
  const absorbed = mod.absorbStatuses(new Map([["bg", "bg: tests 2:14 \u00b7 vite ready (kept) \u00b7 lint \u2717 \u00b7 fmt \u2713 \u00b7 +1"]]), { claudeRow: true });
  assert.deepEqual(absorbed.bg, [
    { kind: "job", name: "tests", elapsed: "2:14" },
    { kind: "service", name: "vite", state: "ready", kept: true },
    { kind: "ended", name: "lint", mark: "\u2717" },
    { kind: "ended", name: "fmt", mark: "\u2713" },
    { kind: "more", count: 1 },
  ]);
  assert.deepEqual(absorbed.rest, []);
  const s = { ...fixture(), statuses: absorbed.rest, bg: absorbed.bg };
  const rows = mod.renderFooter(s, 160, theme).map(plain);
  assert.equal(rows[3], " \uf085  Background tests 2:14 \u00b7 vite ready kept \u00b7 lint \u2717 \u00b7 fmt \u2713 \u00b7 +1");
  // Narrow: what ended fine and the count go first; running and failed work stays.
  assert.equal(plain(mod.renderFooter(s, 34, theme)[3]), "\uf085  Bg tests · vite ready · lint ✗");
  // Another shape stays in the status row.
  assert.deepEqual(mod.absorbStatuses(new Map([["bg", "bg: something new happened"]]), { claudeRow: true }).rest, ["bg: something new happened"]);
});

test("pi-pressure's signals get their own row, with arrows while they move", () => {
  const text = "pressure: cpu 97 \u2191 hot \u00b7 load 1.6 warn \u00b7 mem \u2193 warn \u00b7 thermal hot \u00b7 swap-in 40MB/s ok \u00b7 top vitest";
  const absorbed = mod.absorbStatuses(new Map([["pressure", `\x1b[2m${text}\x1b[0m`]]), { claudeRow: true });
  assert.deepEqual(absorbed.pressure, [
    { kind: "signal", name: "cpu", value: "97", trend: "up", level: "hot" },
    { kind: "signal", name: "load", value: "1.6", level: "warn" },
    { kind: "signal", name: "mem", trend: "down", level: "warn" },
    { kind: "signal", name: "thermal", level: "hot" },
    { kind: "signal", name: "swap-in", value: "40MB/s", level: "ok" },
    { kind: "top", name: "vitest" },
  ]);
  assert.deepEqual(absorbed.rest, []);
  // macOS mem carries a multi-word value; the level stays the last word.
  assert.deepEqual(mod.parsePressureStatus("pressure: mem 83% used \u2191 warn \u00b7 top vitest"), [
    { kind: "signal", name: "mem", value: "83% used", trend: "up", level: "warn" },
    { kind: "top", name: "vitest" },
  ]);
  const s = { ...fixture(), statuses: absorbed.rest, pressure: absorbed.pressure };
  assert.equal(plain(mod.renderFooter(s, 160, theme)[3]), " \uf2db  Pressure cpu  97 \u2191 \u00b7 load 1.6   \u00b7 mem warn \u2193 \u00b7 thermal hot    \u00b7 swap-in  40MB/s   \u00b7 top vitest");
  // Each signal keeps its width as its value, level and arrow change, so nothing after it moves.
  const moved = mod.parsePressureStatus("pressure: cpu 5 ok \u00b7 load 0.4 \u2193 hot \u00b7 mem ok \u00b7 thermal \u2191 warn \u00b7 swap-in 1.5MB/s \u2191 hot \u00b7 top vitest");
  const starts = (row) => [...row.matchAll(/(cpu|load|mem|thermal|swap-in|top) /g)].map((m) => m.index);
  assert.deepEqual(starts(plain(mod.renderFooter({ ...s, pressure: moved }, 160, theme)[3])), starts(plain(mod.renderFooter(s, 160, theme)[3])));
  // Narrow: the culprit and eased signals go; hot and warn signals stay.
  assert.equal(plain(mod.renderFooter(s, 51, theme)[3]), "\uf2db  Pressure cpu  97 \u2191 \u00b7 mem warn \u2193 \u00b7 thermal hot");
  // Label, value and arrow all take the level's color.
  // Zero-width SGR codes stand in for the theme's colors.
  const sgr = { error: 31, warning: 33, muted: 37 };
  const tags = { fg: (color, text) => `\x1b[${sgr[color] ?? 39}m${text}\x1b[0m`, bold: (text) => text };
  const tagged = mod.renderFooter(s, 160, tags)[3];
  const tint = (color, text) => `\x1b[${sgr[color]}m${text}\x1b[0m`;
  for (const [color, label, value] of [["error", "cpu", "97"], ["warning", "load", "1.6"], ["warning", "mem", "warn"], ["error", "thermal", "hot"], ["muted", "swap-in", "40MB/s"]]) {
    assert.match(tagged, new RegExp(`${tint(color, label)} +${tint(color, value)}`.replace(/[[\]/]/g, "\\$&")), label);
  }
  for (const width of [46, 120]) {
    for (const row of mod.renderFooter(s, width, theme).map(plain)) assert.doesNotMatch(row, /[%$#>]\s*$/);
  }
  for (let width = 1; width <= 160; width++) assert.ok(mod.renderFooter(s, width, theme).every((row) => visibleWidth(row) <= width), `width ${width}`);
  // While a dialog waits the footer is one row, without it.
  assert.equal(mod.renderFooter({ ...s, compact: true }, 120, theme).length, 1);
  // Another shape stays in the status row.
  assert.deepEqual(mod.absorbStatuses(new Map([["pressure", "pressure: gpu 99 hot"]]), { claudeRow: true }).rest, ["pressure: gpu 99 hot"]);
  assert.deepEqual(mod.absorbStatuses(new Map([["pressure", "pressure: cpu 97 hot \u00b7 \u28f4\u28ff"]]), { claudeRow: true }).rest, ["pressure: cpu 97 hot \u00b7 \u28f4\u28ff"]);
});

test("pi-marimo's notebook gets its own row under the context row", () => {
  const absorbed = mod.absorbStatuses(new Map([
    ["marimo", "marimo: fit.py \u00b7 running Data loading \u203a Model fit (12s) \u00b7 2 queued \u00b7 1 error \u00b7 also prep.py, plots.py"],
  ]), { claudeRow: true });
  assert.deepEqual(absorbed.marimo, [{ notebook: "fit.py", running: { section: "Data loading \u203a Model fit", elapsed: "12s" }, queued: 2, errors: 1, others: ["prep.py", "plots.py"], notes: [] }]);
  assert.deepEqual(absorbed.rest, []);
  const s = { ...fixture(), statuses: absorbed.rest, marimo: absorbed.marimo };
  const rows = mod.renderFooter(s, 160, theme).map(plain);
  assert.match(rows[2], /^ \uf0e4  Context/);
  assert.equal(rows[3], " \uf02d  Marimo fit.py \u00b7 running Data loading \u203a Model fit 12s \u00b7 2 queued \u00b7 1 error \u00b7 also prep.py, plots.py");
  // Narrower: queued goes first, then the other notebooks become a count, then the label goes and the
  // section shortens to its deepest heading; which notebook is current and how many others never go.
  assert.equal(plain(mod.renderFooter(s, 92, theme)[3]), " \uf02d  Marimo fit.py \u00b7 running Data loading \u203a Model fit 12s \u00b7 1 error \u00b7 also prep.py, plots.py");
  assert.equal(plain(mod.renderFooter(s, 58, theme)[3]), "\uf02d  fit.py \u00b7 running Model fit 12s \u00b7 1 error \u00b7 +2 more");
  // An older pi-marimo sent only a count.
  assert.deepEqual(mod.absorbStatuses(new Map([["marimo", "marimo: fit.py \u00b7 +3 open"]]), { claudeRow: true }).marimo, [{ notebook: "fit.py", others: 3, notes: [] }]);

  const idle = mod.absorbStatuses(new Map([["marimo", "marimo: fit.py \u00b7 disconnected"]]), { claudeRow: true }).marimo;
  assert.deepEqual(idle, [{ notebook: "fit.py", notes: ["disconnected"] }]);
  // Another shape stays in the status row.
  assert.deepEqual(mod.absorbStatuses(new Map([["marimo", "notebook ready"]]), { claudeRow: true }).rest, ["notebook ready"]);
});

test("each of pi-marimo's notebooks gets a row of its own, in key order", () => {
  const absorbed = mod.absorbStatuses(new Map([
    ["marimo-10", "marimo: j.py"],
    ["marimo-2", "marimo: prep.py \u00b7 1 error"],
    ["marimo", "marimo: fit.py \u00b7 running Model fit (3s)"],
    ["marimo-lens", "lens: fit.py \u00b7 S1"],
    ["marimo-x", "marimo: stray.py"],
  ]), { claudeRow: true });
  assert.deepEqual(absorbed.marimo.map((m) => m.notebook), ["fit.py", "prep.py", "j.py"]);
  assert.deepEqual(absorbed.rest, ["marimo: stray.py"]);
  const rows = mod.renderFooter({ ...fixture(), statuses: absorbed.rest, marimo: absorbed.marimo, lens: absorbed.lens }, 160, theme).map(plain);
  assert.equal(rows[3], " \uf02d  Marimo fit.py \u00b7 running Model fit 3s");
  assert.equal(rows[4], " \uf02d  Marimo prep.py \u00b7 1 error");
  assert.equal(rows[5], " \uf02d  Marimo j.py");
  const detailed = mod.absorbStatuses(new Map([["marimo", "marimo: fit.py \u00b7 :2718 \u00b7 2 errors: Model fit (KeyError) +1"]]), { claudeRow: true }).marimo;
  assert.deepEqual(detailed, [{ notebook: "fit.py", where: ":2718", errors: 2, errorDetail: "Model fit (KeyError) +1", notes: [] }]);
  const ds = { ...fixture(), marimo: detailed };
  assert.equal(plain(mod.renderFooter(ds, 160, theme)[3]), " \uf02d  Marimo fit.py:2718 \u00b7 2 errors: Model fit (KeyError) +1");
  assert.equal(plain(mod.renderFooter(ds, 30, theme)[3]), "\uf02d  fit.py:2718 \u00b7 2 errors");
  assert.match(rows[6], /Lens fit\.py/);
});

test("a notebook open in no browser is dimmed and keeps pi-marimo's link, so a click opens it", () => {
  const link = (url, text) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
  const waiting = `marimo: ${link("http://127.0.0.1:2718/", "0_kcore.py")} \u00b7 :2718 \u00b7 not open`;
  const absorbed = mod.absorbStatuses(new Map([["marimo", waiting], ["marimo-2", "marimo: fit.py \u00b7 :2719 \u00b7 1 queued"]]), { claudeRow: true });
  // Parsed like any notebook's status; only the waiting one carries a URL.
  assert.deepEqual(absorbed.marimo, [
    { notebook: "0_kcore.py", where: ":2718", notes: ["not open"], url: "http://127.0.0.1:2718/" },
    { notebook: "fit.py", where: ":2719", queued: 1, notes: [] },
  ]);
  assert.deepEqual(absorbed.rest, []);
  const paint = { fg: (color, text) => `<${color}>${text}</>`, bold: (text) => `<b>${text}</b>` };
  const rows = mod.renderFooter({ ...fixture(), marimo: absorbed.marimo }, 160, paint);
  const [first, second] = rows.slice(3, 5);
  // The name is a link to the notebook, dim (not bold accent) with a dim note; open notebooks look as before.
  assert.ok(first.includes(link("http://127.0.0.1:2718/", "<muted>0_kcore.py</>")));
  assert.ok(first.includes("<dim>not open</>"));
  assert.equal(plain(mod.renderFooter({ ...fixture(), marimo: absorbed.marimo }, 160, theme)[3]), " \uf02d  Marimo 0_kcore.py:2718 \u00b7 not open");
  assert.ok(second.includes("<b><accent>fit.py</></b>"));
  assert.ok(!second.includes("\x1b]8"));
  // A narrow width keeps the link on the short name too.
  assert.ok(mod.renderFooter({ ...fixture(), marimo: absorbed.marimo }, 40, paint)[3].includes("\x1b]8;;http://127.0.0.1:2718/"));
  // Only http(s) targets are kept.
  assert.equal(mod.osc8Url(`x ${link("file:///etc/passwd", "y")}`), undefined);
  assert.equal(mod.osc8Url("plain"), undefined);
});

test("pi-marimo's Lens selections get their own row under the marimo row", () => {
  const absorbed = mod.absorbStatuses(new Map([
    ["marimo", "marimo: fit.py"],
    ["marimo-lens", "lens: fit.py \u00b7 S1 \"make this blue\" \u00b7 S2 \u00b7 also prep.py 1"],
  ]), { claudeRow: true });
  assert.deepEqual(absorbed.lens, { notebook: "fit.py", selections: [{ label: "S1", note: "make this blue" }, { label: "S2", note: undefined }], others: ["prep.py 1"] });
  assert.deepEqual(absorbed.rest, []);
  const s = { ...fixture(), statuses: absorbed.rest, marimo: absorbed.marimo, lens: absorbed.lens };
  const rows = mod.renderFooter(s, 160, theme).map(plain);
  assert.match(rows[3], /Marimo fit\.py/);
  assert.equal(rows[4], " \uf06e  Lens fit.py \u00b7 S1 make this blue \u00b7 S2 \u00b7 also prep.py 1");
  for (const width of [46, 120]) for (const row of mod.renderFooter(s, width, theme)) assert.ok(visibleWidth(row) <= width);
  // Another shape stays in the status row.
  assert.deepEqual(mod.absorbStatuses(new Map([["marimo-lens", "lens ready"]]), { claudeRow: true }).rest, ["lens ready"]);
});

test("settings previews show targets without phase suffixes or changes to effective state and row budget", () => {
  for (const phase of ["pending", "applying"]) for (const width of [46, 120, 180]) {
    const s = { ...fixture(), workflow: { kind: "work", key: "alt+w" }, mode: { kind: "auto", key: "alt+a" },
      actions: { "workflow.cycle": {}, "reasoning.cycle": {}, "approvals.open": {} } };
    const before = mod.layoutFooter(s, width, theme);
    s.settingsCycle = { id: "preview", phase, settings: [
      { key: "workflow", baseline: "work", target: "plan", actual: "work", label: "plan" },
      { key: "reasoning", baseline: "xhigh", target: "high", actual: "xhigh", label: "high" },
      { key: "approvals", baseline: "auto", target: "bypassPermissions", actual: "auto", label: "yolo" },
    ] };
    const layout = mod.layoutFooter(s, width, theme);
    const text = layout.lines.map(plain).join("\n");
    assert.equal(layout.lines.length, before.lines.length);
    assert.ok(layout.lines.every(line => visibleWidth(line) <= width));
    assert.match(text, /plan/);
    assert.match(text, /yolo/);
    assert.doesNotMatch(text, /pending|applying/);
    if (width >= 120) {
      assert.match(text, /high/);
      assert.match(text, /opus-5\.5/, "the preview retains the effective physical model");
    }
    assert.equal(s.workflow.kind, "work"); assert.equal(s.mode.kind, "auto");
    for (const hit of layout.hits) assert.ok(hit.startCol >= 0 && hit.endCol <= width);
    const blocked = mod.layoutFooter({ ...s, compact: true }, width, theme);
    assert.equal(blocked.lines.length, 1); assert.deepEqual(blocked.hits, []);
    assert.doesNotMatch(blocked.lines.join("\n"), /pending|applying/);
    const child = mod.renderFooter({ ...s, readOnly: true }, width, theme).join("\n");
    assert.doesNotMatch(child, /pending|applying/);
  }
});

test("narrow previews retain atomic values without phase suffixes or partial-value hits", () => {
  const s = { ...fixture(), workflow: { kind: "work" }, mode: { kind: "auto" },
    actions: { "approvals.open": {} },
    settingsCycle: { id: "preview", phase: "pending", settings: [{ key: "approvals", baseline: "auto", target: "acceptEdits", actual: "auto", label: "accept edits" }] } };
  for (let width = 1; width < 46; width++) {
    const layout = mod.layoutFooter(s, width, theme);
    for (const row of layout.lines) {
      assert.ok(visibleWidth(row) <= width);
      assert.doesNotMatch(plain(row), /pending|applying/);
    }
    for (const hit of layout.hits.filter(hit => hit.action === "approvals.open")) {
      assert.ok(hit.startCol >= 0 && hit.endCol <= width);
      assert.match(plain(layout.lines[hit.row]), /accept edits \(legacy\)/);
    }
  }
});

test("external text is sanitized and over-100 gauges are bounded", () => {
  const s = fixture();
  s.git.project = "project\x1b[2J\nattack";
  s.quotas[0].windows[0].used = 125;
  const text = mod.renderFooter(s, 160, theme).join("\n");
  assert.ok(!text.includes("\x1b[2J")); assert.match(text, /125%/);
  assert.equal(mod.shortModel("claude-sonnet-4-5-20250929"), "sonnet-4.5");
});

function host(entries = [], cwd = os.tmpdir(), mode = "tui", nativeBranch = null) {
  const handlers = new Map(), commands = new Map(), virtualModels = new Map(), statuses = new Map(), notices = [], workingMessages = [];
  const commandInfos = [], tools = [];
  let footer, editorFactory, disposed = 0, paints = 0, name = "", trusted = false;
  const listeners = new Map();
  const pi = {
    events: {
      on(channel, listener) { listeners.set(channel, [...(listeners.get(channel) ?? []), listener]); return () => {}; },
      emit(channel, data) { for (const listener of listeners.get(channel) ?? []) listener(data); },
    },
    on(event, handler) {
      const previous = handlers.get(event);
      handlers.set(event, previous ? (...args) => {
        const result = previous(...args);
        return result?.then ? result.then(() => handler(...args)) : handler(...args);
      } : handler);
      return () => {};
    },
    registerEntryRenderer() {},
    registerCommand(key, command) { commands.set(key, command); },
    registerVirtualModel(definition) { virtualModels.set(`${definition.provider}/${definition.id}`, definition); },
    getThinkingLevel: () => "xhigh", getSessionName: () => name,
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
    getCommands: () => commandInfos, getAllTools: () => tools,
  };
  const ctx = {
    mode, cwd, model: { provider: "openai-codex", id: "gpt-6-astra", contextWindow: 200000, reasoning: true },
    sessionManager: { getEntries: () => entries, getBranch: () => entries, getSessionId: () => "footer-test", getLeafId: () => entries.at(-1)?.id ?? null },
    modelRegistry: { isUsingOAuth: () => true,
      getApiKeyForProvider: async (p) => p === "openai-codex" ? jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } }) : undefined },
    isIdle: () => true, hasPendingMessages: () => false, isProjectTrusted: () => trusted,
    getContextUsage: () => ({ tokens: null, percent: null, contextWindow: 200000 }),
    ui: {
      setWorkingMessage(message) { workingMessages.push(message); },
      setStatus(key, value) {
        if (value === undefined) statuses.delete(key);
        else statuses.set(key, value);
      },
      setFooter(factory) {
        footer?.dispose();
        footer = factory?.({ requestRender() { paints++; } }, theme, {
          getGitBranch: () => nativeBranch, getExtensionStatuses: () => statuses,
          onBranchChange: () => () => { disposed++; },
        });
      },
      notify(text) { notices.push(text); },
      theme,
      getEditorComponent: () => editorFactory,
      setEditorComponent(factory) { editorFactory = factory; },
    },
  };
  mod.default(pi);
  return { handlers, commands, virtualModels, ctx, entries, statuses, notices, pi, workingMessages, commandInfos, tools,
    set trusted(value) { trusted = value; },
    get editorFactory() { return editorFactory; }, set editorFactory(f) { editorFactory = f; },
    get footer() { return footer; }, get disposed() { return disposed; }, get paints() { return paints; },
  };
}

test("footer displays an optional read-only waterfall snapshot without owning routing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-waterfall-"));
  const originalFetch = globalThis.fetch, originalCache = process.env.CLAUDE_STATUSLINE_CACHE_DIR;
  process.env.CLAUDE_STATUSLINE_CACHE_DIR = dir;
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error("Offline test: no network"); };
  let h;
  try {
    h = host([], dir);
    h.ctx.model = { provider: "waterfall", id: "auto", api: "pi-virtual", contextWindow: 0 };
    h.ctx.modelRegistry.getApiKeyForProvider = async () => undefined;
    h.ctx.modelRegistry.find = (provider, id) => ({ provider, id, api: "fake-provider", contextWindow: 200000, reasoning: true });
    let route;
    h.pi.events.on("pi-plugins.model-waterfall.v1", request => {
      if (request.kind === "query" && route) request.snapshot = structuredClone(route);
    });
    await h.handlers.get("session_start")({}, h.ctx);
    assert.equal(h.virtualModels.size, 0, "the footer never registers a router");
    assert.equal(h.commands.has("waterfall"), false);
    assert.match(plain(h.footer.render(160).join("\n")), /auto/);
    route = { version: 1, physical: { provider: "anthropic", id: "claude-opus-5-5", thinkingLevel: "medium" }, skipped: [], observedAt: Date.now() };
    await refreshFrame(h);
    assert.match(plain(h.footer.render(160).join("\n")), /auto.*opus-5\.5/);
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /waterfall\/auto → anthropic\/claude-opus-5-5/);
    h.ctx.modelRegistry.find = () => { throw new Error("physical model removed"); };
    assert.match(plain(h.footer.render(160).join("\n")), /Claude · limits unavailable/);
    route = undefined;
    await refreshFrame(h);
    assert.doesNotMatch(plain(h.footer.render(160).join("\n")), /auto.*opus-5\.5/);
    assert.ok(calls.every(url => url.includes("api.anthropic.com")), "an event snapshot never requests another provider's credentials");
  } finally {
    await h?.handlers.get("session_shutdown")?.({}, h.ctx);
    globalThis.fetch = originalFetch;
    if (originalCache === undefined) delete process.env.CLAUDE_STATUSLINE_CACHE_DIR; else process.env.CLAUDE_STATUSLINE_CACHE_DIR = originalCache;
    await rm(dir, { recursive: true, force: true });
  }
});

test("footer shows a worker build and a consultation from the published snapshot", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-plan-pair-"));
  const originalFetch = globalThis.fetch, originalCache = process.env.CLAUDE_STATUSLINE_CACHE_DIR;
  process.env.CLAUDE_STATUSLINE_CACHE_DIR = dir;
  globalThis.fetch = async () => { throw new Error("Offline test: no network"); };
  let h;
  try {
    h = host([], dir);
    const model = id => ({ provider: "anthropic", id, api: "fake", contextWindow: 200000, reasoning: true });
    const fable = { provider: "anthropic", id: "claude-fable-5-5" }, opus = { provider: "anthropic", id: "claude-opus-5-5" };
    h.ctx.model = model(opus.id);
    h.ctx.modelRegistry.getApiKeyForProvider = async () => undefined;
    h.ctx.modelRegistry.find = (provider, id) => ({ provider, id, api: "fake", contextWindow: 200000, reasoning: true });
    let route;
    h.pi.events.on("pi-plugins.plan-pair.v2", request => {
      if (request.kind === "query" && route) request.snapshot = structuredClone(route);
    });
    await h.handlers.get("session_start")({}, h.ctx);
    const snapshot = (phase, next) => ({ version: 2, phase, home: fable, worker: opus, next });
    await refreshFrame(h);
    assert.doesNotMatch(plain(h.footer.render(160).join("\n")), /building|consulting/);
    route = snapshot("build", opus);
    await refreshFrame(h);
    assert.match(plain(h.footer.render(160).join("\n")), /opus-5\.5 building · then fable-5\.5/);
    for (const width of [46, 120, 180]) {
      const rows = h.footer.render(width).map(plain);
      assert.ok(rows.every(row => visibleWidth(row) <= width));
      assert.match(rows.join("\n"), /opus-5\.5/, `build at ${width}`);
      h.pi.events.emit("herdr:blocked", { active: true });
      const blocked = h.footer.render(width).map(plain);
      assert.equal(blocked.length, 1);
      assert.ok(visibleWidth(blocked[0]) <= width);
      h.pi.events.emit("herdr:blocked", { active: false });
    }
    h.ctx.model = model(fable.id);
    route = snapshot("consult", fable);
    await refreshFrame(h);
    assert.match(plain(h.footer.render(160).join("\n")), /fable-5\.5 consulting · then opus-5\.5/);
    // A snapshot for another model than the selected one is ignored.
    route = snapshot("build", opus);
    await refreshFrame(h);
    assert.doesNotMatch(plain(h.footer.render(160).join("\n")), /building/);
  } finally {
    await h?.handlers.get("session_shutdown")?.({}, h.ctx);
    globalThis.fetch = originalFetch;
    if (originalCache === undefined) delete process.env.CLAUDE_STATUSLINE_CACHE_DIR; else process.env.CLAUDE_STATUSLINE_CACHE_DIR = originalCache;
    await rm(dir, { recursive: true, force: true });
  }
});

test("waterfall footer reads only the routed Neon variant, never a generic medium quota", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-neon-"));
  const originalFetch = globalThis.fetch;
  const resetTime = new Date(Date.now() + 3_600_000).toISOString();
  const called = [];
  globalThis.fetch = async (url) => {
    called.push(String(url));
    if (String(url).endsWith("loadCodeAssist")) return new Response(JSON.stringify({ cloudaicompanionProject: "synthetic-project" }));
    if (String(url).endsWith("retrieveUserQuotaSummary")) return new Response(JSON.stringify({ groups: [{ buckets: [
      { bucketId: "gemini-5h", remainingFraction: 0.9, resetTime },
      { bucketId: "gemini-weekly", remainingFraction: 0.9, resetTime },
      { bucketId: "gemini-argon-wtu-weekly", remainingFraction: 0.9, resetTime },
    ] }] }));
    return new Response(JSON.stringify({ models: {
      "gemini-4-neon-high": { quotaInfo: { remainingFraction: 0.01, resetTime } },
      "gemini-4-neon-medium": { quotaInfo: { remainingFraction: 0.8, resetTime } },
    } }));
  };
  let h;
  try {
    h = host([], dir);
    h.ctx.model = { provider: "waterfall", id: "auto", api: "pi-virtual", contextWindow: 0 };
    h.ctx.modelRegistry.find = (provider, id) => ({ provider, id, api: "google", baseUrl: "https://cloudcode-pa.googleapis.com", contextWindow: 200000, reasoning: true });
    h.ctx.modelRegistry.getApiKeyForProvider = async provider => provider === "google" ? "ya29.synthetic" : undefined;
    let route = { version: 1, physical: { provider: "google", id: "antigravity-gemini-4-neon", thinkingLevel: "high", quotaVariant: "gemini-4-neon-high" }, skipped: [], observedAt: Date.now() };
    h.pi.events.on("pi-plugins.model-waterfall.v1", request => { if (request.kind === "query") request.snapshot = structuredClone(route); });
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(160).join("\n")), /Antigravity.*Neon high 99% used/));
    assert.equal(called.filter(url => url.endsWith("fetchAvailableModels")).length, 1);
    route = { ...route, physical: { ...route.physical, thinkingLevel: "medium", quotaVariant: "gemini-4-neon-medium" } };
    await h.handlers.get("model_select")({}, h.ctx);
    assert.doesNotMatch(plain(h.footer.render(160).join("\n")), /Neon high 99% used/);
    await vi.waitFor(() => assert.match(plain(h.footer.render(160).join("\n")), /Antigravity.*Neon medium 20% used/));
  } finally {
    await h?.handlers.get("session_shutdown")?.({}, h.ctx);
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});


function syntheticCodex(h, account = "acct-1") {
  h.ctx.modelRegistry.getApiKeyForProvider = async (provider) => provider === "openai-codex"
    ? jwt({ "https://api.openai.com/auth": { chatgpt_account_id: account } }) : undefined;
  return h;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const footerText = (h, width = 180) => h.footer.render(width).map(plain).join("\n");
const quotaResponse = (used = 25) => new Response(JSON.stringify(codexUsage(used, Date.now())));

// Native status changes request a frame without a public status-change event.
// The footer coalesces discovery after that frame; the subsequent frame is fresh.
async function refreshFrame(h) {
  h.footer.render(120);
  await new Promise((resolve) => setImmediate(resolve));
}

const ASTRA_OPUS = { id: "astra-opus", name: "Astra-Opus", members: [
  { route: "openai", family: "astra", tiers: ["premium"] },
  { route: "anthropic", family: "opus", tiers: ["strong"] },
  { route: "anthropic", family: "sonnet", tiers: ["balanced", "fast"] },
] };
/** Runs with a private agent directory, offline; `write` replaces its model-families.json. */
async function withFamilies(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-families-"));
  const originalFetch = globalThis.fetch;
  const saved = ["PI_CODING_AGENT_DIR", "CLAUDE_STATUSLINE_CACHE_DIR"].map((key) => [key, process.env[key]]);
  for (const [key] of saved) process.env[key] = dir;
  globalThis.fetch = async () => { throw new Error("Offline test: no network"); };
  const file = path.join(dir, "model-families.json");
  const write = (value) => writeFile(file, typeof value === "string" ? value : JSON.stringify({ version: 1, hybrids: [value] }));
  const hosts = [];
  const start = async (provider, id, mode = "tui") => {
    const h = host([], dir, mode);
    hosts.push(h);
    h.ctx.modelRegistry.getApiKeyForProvider = async () => undefined;
    h.ctx.model = { provider, id, api: "fake", contextWindow: 200000, reasoning: true };
    return h;
  };
  try { await run({ write, start }); } finally {
    for (const h of hosts) await h.handlers.get("session_shutdown")?.({}, h.ctx);
    globalThis.fetch = originalFetch;
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  }
}
const modelRow = (h, width = 160) => h.footer.render(width).map(plain).find((row) => /reasoning/.test(row)) ?? "";

test("familyLabel names the active hybrid, else the model's route", () => {
  const table = (hybrid) => familyTable([], { version: 1, hybrids: hybrid ? [hybrid] : [] });
  const label = (provider, id, hybrid = ASTRA_OPUS, exhausted = []) => mod.familyLabel(table(hybrid), provider, id, new Set(exhausted));
  for (const [provider, id] of [["openai", "gpt-6.3-astra"], ["openai-codex", "gpt-6.3-astra"], ["anthropic", "claude-opus-5-6"], ["anthropic", "claude-sonnet-5-5"]]) {
    assert.equal(label(provider, id), "AstraOpus", `${provider}/${id}`);
  }
  for (const blocked of ["anthropic", "openai-codex", "hybrid:astra-opus"]) {
    assert.equal(label("openai-codex", "gpt-6.3-astra", ASTRA_OPUS, [blocked]), "OpenAI", blocked);
    assert.equal(label("anthropic", "claude-opus-5-6", ASTRA_OPUS, [blocked]), "Anthropic", blocked);
  }
  assert.equal(label("openai", "gpt-6.3-astra", { ...ASTRA_OPUS, enabled: false }), "OpenAI");
  assert.equal(label("openai", "gpt-6.3-astra", { ...ASTRA_OPUS, name: "Research Team" }), "Research Team");
  assert.equal(label("openai", "gpt-6.3-astra", { ...ASTRA_OPUS, name: "\x1b[31mRed\x1b[0m\nTeam" }), "Red Team");
  assert.equal(label("openai", "gpt-6.3-astra", { ...ASTRA_OPUS, name: " " }), "AstraOpus", "a blank name uses the id");
  assert.equal(label("openai", "gpt-6.3-astra", null), "OpenAI");
  assert.equal(label("anthropic", "claude-fable-5-5"), "Anthropic");
  assert.equal(label("openai", "gpt-6.3-sol"), "OpenAI");
  assert.equal(label("google", "gemini-4-neon"), "Gemini");
  assert.equal(label("google", "antigravity-gemini-4-neon"), "Antigravity Gemini");
  assert.equal(label("google", "antigravity-claude-opus-5-5"), "Antigravity Claude");
  assert.equal(label("muse-code", "muse-spark-1.1"), "Muse Code");
  assert.equal(label("google", "mystery"), undefined);
  assert.equal(label("ollama", "llama"), undefined);
});

test("the model row follows the family through changes, quota, model switches and restarts", () => withFamilies(async ({ write, start }) => {
  await write(ASTRA_OPUS);
  const h = await start("openai-codex", "gpt-6.3-astra");
  let catalogReads = 0, rungs;
  h.ctx.modelRegistry.getAll = () => { catalogReads++; return []; };
  h.pi.events.on("pi-plugins.model-waterfall.v1", (request) => {
    if (rungs) request.snapshot = { version: 1, skipped: [], observedAt: Date.now(), rungs };
  });
  await h.handlers.get("session_start")({}, h.ctx);
  assert.match(modelRow(h), /gpt-6\.3-astra · AstraOpus · .*reasoning xhigh/);
  for (let i = 0; i < 5; i++) await refreshFrame(h);
  assert.equal(catalogReads, 1, "rendering never reloads the table");

  await write({ ...ASTRA_OPUS, enabled: false });
  h.pi.events.emit("pi-plugins.model-families-changed.v1", {});
  await refreshFrame(h);
  assert.match(modelRow(h), /astra · OpenAI · /);
  await write(ASTRA_OPUS);
  h.pi.events.emit("pi-plugins.model-families-changed.v1", {});
  await refreshFrame(h);
  assert.match(modelRow(h), /astra · AstraOpus · /);

  const rung = (provider, state, members) => ({ provider, model: "m", state, ...(members ? { members } : {}) });
  for (const [state, expected] of [
    [[rung("anthropic", "exhausted")], "OpenAI"],
    [[rung("anthropic", "unknown")], "AstraOpus"],
    [[rung("hybrid:astra-opus", "exhausted", [rung("anthropic", "available")])], "OpenAI"],
    [[rung("hybrid:astra-opus", "available")], "AstraOpus"],
  ]) {
    rungs = state;
    await refreshFrame(h);
    // The next frame shows what the refresh above prepared.
    assert.match(modelRow(h), new RegExp(`astra · ${expected} · `), JSON.stringify(state));
  }

  h.ctx.model = { ...h.ctx.model, provider: "anthropic", id: "claude-haiku-5-5" };
  await h.handlers.get("model_select")({}, h.ctx);
  await refreshFrame(h);
  assert.match(modelRow(h), /haiku-5\.5 · Anthropic · /);
  h.ctx.model = { ...h.ctx.model, provider: "ollama", id: "llama" };
  await h.handlers.get("model_select")({}, h.ctx);
  await refreshFrame(h);
  assert.match(modelRow(h), /llama · [^·]*reasoning/, "an unknown route has no label");

  await h.handlers.get("session_shutdown")({}, h.ctx);
  h.pi.events.emit("pi-plugins.model-families-changed.v1", {});
  await write("{ not json");
  h.ctx.model = { ...h.ctx.model, provider: "anthropic", id: "claude-opus-5-6" };
  h.ctx.modelRegistry.getAll = () => { throw new Error("no catalog"); };
  await h.handlers.get("session_start")({}, h.ctx);
  assert.match(modelRow(h), /opus-5\.6 · Anthropic · /, "broken settings and catalog keep the built-in routes");
}));

test("the family follows the physical model for routed, worker and other sessions, and RPC loads none", () => withFamilies(async ({ write, start }) => {
  await write(ASTRA_OPUS);
  const h = await start("waterfall", "auto");
  h.ctx.model.api = "pi-virtual";
  h.ctx.modelRegistry.find = (provider, id) => ({ provider, id, api: "fake", contextWindow: 200000, reasoning: true });
  let physical, pair;
  h.pi.events.on("pi-plugins.model-waterfall.v1", (request) => {
    request.snapshot = { version: 1, skipped: [], observedAt: Date.now(), ...(physical ? { physical } : {}) };
  });
  h.pi.events.on("pi-plugins.plan-pair.v2", (request) => { if (request.kind === "query" && pair) request.snapshot = structuredClone(pair); });
  await h.handlers.get("session_start")({}, h.ctx);
  assert.doesNotMatch(modelRow(h), /AstraOpus|Anthropic|OpenAI/, "nothing has answered yet");
  physical = { provider: "anthropic", id: "claude-opus-5-6", thinkingLevel: "high" };
  await refreshFrame(h);
  assert.match(modelRow(h), /auto → .*opus-5.6 · AstraOpus · /);

  const fable = { provider: "anthropic", id: "claude-fable-5-5" }, astra = { provider: "openai-codex", id: "gpt-6.3-astra" };
  h.ctx.model = { ...astra, api: "fake", contextWindow: 200000, reasoning: true };
  pair = { version: 2, phase: "build", home: fable, worker: astra, next: astra };
  await refreshFrame(h);
  assert.match(modelRow(h), /astra building · then fable-5\.5 · AstraOpus · /);
  h.ctx.model = { ...h.ctx.model, ...fable };
  pair = { ...pair, phase: "consult", next: fable };
  await refreshFrame(h);
  assert.match(modelRow(h), /fable-5\.5 consulting · then gpt-6\.3-astra · Anthropic · /);

  const request = { version: 1 };
  h.pi.events.emit("pi-plugins.session-chrome.v1", request);
  const child = (provider, model) => request.service.footer({
    cwd: h.ctx.cwd, provider, model, thinking: "low",
    context: { tokens: 1000, contextWindow: 200000, percent: 1 },
    totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, compactions: 0, started: Date.now() },
  }, 160, theme).map(plain).find((row) => /reasoning/.test(row));
  assert.match(child("openai-codex", "gpt-6.3-astra"), /astra · AstraOpus · /);
  assert.match(child("ollama", "llama"), /llama · [^·]*reasoning/, "main's family is not inherited");

  const rpc = await start("openai-codex", "gpt-6.3-astra", "rpc");
  rpc.ctx.modelRegistry.getAll = () => assert.fail("RPC never loads the table");
  await rpc.handlers.get("session_start")({}, rpc.ctx);
  rpc.pi.events.emit("pi-plugins.model-families-changed.v1", {});
  await rpc.handlers.get("model_select")({}, rpc.ctx);
  assert.equal(rpc.footer, undefined);
}));

test("the family segment is inert, never wraps and yields before other model state", () => {
  const s = { ...fixture(), family: "AstraOpus", actions: { "model.open": {}, "reasoning.cycle": {} }, primaryKeys: { model: "ctrl+l" } };
  for (const width of [46, 120, 180]) {
    const { lines, hits } = mod.layoutFooter(s, width, theme);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.equal(lines.length, mod.layoutFooter({ ...s, family: undefined }, width, theme).lines.length);
    const index = lines.findIndex((line) => /reasoning/.test(line)), line = lines[index];
    const own = hits.filter((hit) => hit.row === index);
    assert.deepEqual(own.map((hit) => [hit.action, sliceByColumn(line, hit.startCol, hit.endCol - hit.startCol)]),
      [["model.open", "opus-5.5"], ["reasoning.cycle", "xhigh"], ["model.open", "ctrl+l"]], `hits at ${width}`);
    if (width >= 120) assert.match(line, /opus-5\.5 · AstraOpus · .*reasoning xhigh · ctrl\+l/);
    const compact = mod.renderFooter({ ...s, compact: true }, width, theme);
    assert.equal(compact.length, 1);
    assert.doesNotMatch(compact[0], /AstraOpus/);
  }
  const long = mod.renderFooter({ ...s, model: "auto", routedTo: "claude-opus-5-5", family: "A very long research family name" }, 60, theme).find((line) => /reasoning/.test(line));
  assert.match(long, /auto → opus-5\.5 · .*reasoning xhigh · ctrl\+l/);
  assert.doesNotMatch(long, /research/);
});

test("Git polling exposes staging details and outside Git stays quiet without a native branch fallback", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-git-poll-"));
  const oldHome = process.env.HOME;
  process.env.HOME = dir;
  let h;
  try {
    execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
    await writeFile(path.join(dir, "staged"), "hello");
    execFileSync("git", ["add", "staged"], { cwd: dir });
    await writeFile(path.join(dir, "staged"), "changed again");
    await mkdir(path.join(dir, "nested"));
    await writeFile(path.join(dir, "nested", "one"), "one");
    await writeFile(path.join(dir, "nested", "two"), "two");
    h = host([], dir, "tui", "fallback");
    h.ctx.model = { provider: "test", id: "test", contextWindow: 1000 };
    await h.handlers.get("session_start")({}, h.ctx);
    assert.match(h.footer.render(160)[0], /!/);
    await vi.waitFor(() => assert.match(h.footer.render(160)[0], /main \*/));
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /3 changed paths; 1 staged, 1 unstaged, 2 untracked, 0 conflicts/);
    assert.match(h.notices.at(-1), /Upstream: no upstream/);
    await h.handlers.get("session_shutdown")({}, h.ctx);
    await rm(path.join(dir, ".git"), { recursive: true, force: true });
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.doesNotMatch(h.footer.render(160)[0], /!/));
    assert.match(h.footer.render(160)[0], new RegExp(path.basename(dir)));
    assert.doesNotMatch(h.footer.render(160)[0], /!|fallback|no upstream|changed/);
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /Git status: outside a Git repository/);
  } finally {
    await h?.handlers.get("session_shutdown")?.({}, h.ctx);
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a real linked worktree with broken common metadata is unavailable, not outside Git", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-broken-worktree-"));
  const main = path.join(dir, "main"), linked = path.join(dir, "linked");
  const oldGitDir = process.env.GIT_DIR;
  let h;
  try {
    execFileSync("git", ["init", "-b", "main", main], { stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Footer test", "-c", "user.email=footer@example.invalid", "-c", "commit.gpgSign=false", "-c", `core.hooksPath=${os.devNull}`, "commit", "--allow-empty", "-m", "test: base"], { cwd: main, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "linked", linked], { cwd: main, stdio: "ignore" });
    h = host([], linked, "tui", "fallback");
    h.ctx.model = { provider: "test", id: "test", contextWindow: 1000 };
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(h.footer.render(160)[0], /linked · \ue725 /));
    // Explicit admin-directory selection reproduces Git's non-discovery fatal;
    // the worktree still points at real but now invalid common metadata.
    process.env.GIT_DIR = path.join(main, ".git", "worktrees", "linked");
    await rm(path.join(main, ".git", "objects"), { recursive: true });
    assert.throws(() => execFileSync("git", ["status"], { cwd: linked, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] }),
      (error) => error.status === 128 && /fatal: not a git repository: .*worktrees/.test(error.stderr.toString()));
    await h.handlers.get("agent_settled")({}, h.ctx);
    await vi.waitFor(() => assert.match(h.footer.render(160)[0], /!/));
    assert.doesNotMatch(h.footer.render(160)[0], /no upstream|changed/);
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /Git status: git unavailable/);
  } finally {
    await h?.handlers.get("session_shutdown")?.({}, h.ctx);
    if (oldGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = oldGitDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("production polling preserves raw path bytes and UTF-8 tracking headers", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-raw-status-"));
  const oldPath = process.env.PATH, oldHome = process.env.HOME;
  let h;
  try {
    const output = Buffer.concat([
      Buffer.from("# branch.oid aabbccddeeff\0# branch.head café/日本\0# branch.upstream origin/café/日本\0? "),
      Buffer.from([0xff, 0, 0x3f, 0x20, 0xfe, 0]),
    ]);
    await writeFile(path.join(dir, "git"), `#!${process.execPath}\nif (process.argv.includes("status")) {\nconst expected = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--ahead-behind", "--untracked-files=all", "-z"];\nif (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected) || process.env.LC_ALL !== "C" || process.env.GIT_OPTIONAL_LOCKS !== "0") process.exit(99);\nprocess.stdout.write(Buffer.from(${JSON.stringify(output.toString("base64"))}, "base64"));\n} else process.exit(1);\n`, { mode: 0o755 });
    process.env.PATH = dir; process.env.HOME = dir;
    h = host([], dir);
    h.ctx.model = { provider: "test", id: "test", contextWindow: 1000 };
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(h.footer.render(240)[0], /café\/日本 \*/));
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /2 changed paths; 0 staged, 0 unstaged, 2 untracked/);
    assert.match(h.notices.at(-1), /Upstream: upstream missing \(origin\/café\/日本;/);
    assert.doesNotMatch(h.notices.at(-1), /0 ahead|no upstream/);
  } finally {
    await h?.handlers.get("session_shutdown")?.({}, h.ctx);
    for (const [key, value] of [["PATH", oldPath], ["HOME", oldHome]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("Git polling distinguishes explicit non-repository errors from actual failures", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-git-errors-"));
  const oldPath = process.env.PATH, oldHome = process.env.HOME, oldLocale = process.env.LC_ALL;
  process.env.HOME = dir; process.env.LC_ALL = "fr_FR.UTF-8";
  let h;
  try {
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    process.env.PATH = bin;
    for (const [stderr, code, quiet] of [
      [undefined, 0, false], // Missing executable.
      ["fatal: permission denied\n", 128, false],
      ["fatal: not a git repository: /tmp/main/.git/worktrees/linked\n", 128, false],
      ["fatal: not a git repository (or any of the parent directories): .git\n", 1, false],
      ["fatal: not a git repository (or any of the parent directories): .git\n", 128, true],
      ["fatal: not a git repository (or any parent up to mount point /Volumes/test)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n", 128, true],
      ["", 0, false], // Successful but empty/malformed status.
    ]) {
      const executable = path.join(bin, "git");
      const stub = async (message, exitCode) => {
        if (message === undefined) await rm(executable, { force: true });
        else await writeFile(executable, `#!${process.execPath}\nif (process.env.LC_ALL !== "C" && process.argv.includes("status")) process.exit(99);\nprocess.stderr.write(${JSON.stringify(message)}); process.exit(${exitCode});\n`, { mode: 0o755 });
      };
      // Start from the opposite measured state so initial unavailable/other
      // async paints cannot satisfy the outcome assertion prematurely.
      await stub("fatal: not a git repository (or any of the parent directories): .git\n", 128);
      h = host([], dir, "tui", "fallback");
      h.ctx.model = { provider: "test", id: "test", contextWindow: 1000 };
      await h.handlers.get("session_start")({}, h.ctx);
      await vi.waitFor(() => assert.doesNotMatch(h.footer.render(160)[0], /!/));
      if (quiet) {
        await stub(undefined, 0);
        await h.handlers.get("agent_settled")({}, h.ctx);
        await vi.waitFor(() => assert.match(h.footer.render(160)[0], /!/));
      }
      await stub(stderr, code);
      await h.handlers.get("agent_settled")({}, h.ctx);
      await vi.waitFor(() => {
        if (quiet) assert.doesNotMatch(h.footer.render(160)[0], /!/);
        else assert.match(h.footer.render(160)[0], /!/);
      });
      const row = h.footer.render(160)[0];
      assert.match(row, new RegExp(path.basename(dir)));
      assert.doesNotMatch(row, /no upstream|changed|conflict/);
      if (quiet) assert.doesNotMatch(row, /!/);
      else assert.match(row, /!/);
      await h.commands.get("status").handler("details", h.ctx);
      assert.match(h.notices.at(-1), quiet ? /outside a Git repository/ : /Git status: git unavailable/);
      await h.handlers.get("session_shutdown")({}, h.ctx);
      h = undefined;
    }
  } finally {
    await h?.handlers.get("session_shutdown")?.({}, h.ctx);
    for (const [key, value] of [["PATH", oldPath], ["HOME", oldHome], ["LC_ALL", oldLocale]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("factory is inert in non-TUI modes and does not replace the editor", async () => {
  for (const mode of ["print", "json", "rpc"]) {
    const h = host([], os.tmpdir(), mode);
    await h.handlers.get("session_start")({}, h.ctx);
    assert.equal(h.footer, undefined);
    await h.handlers.get("turn_start")({}, h.ctx);
    await h.handlers.get("session_shutdown")({}, h.ctx);
  }
});

// Hold OAuth lookup open so shutdown must cancel both owned timer handles.
// All quota IO is isolated; saved callbacks can be invoked after cancellation.
async function withLifecycleHost(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-cleanup-"));
  const oldHome = process.env.HOME, oldCache = process.env.CLAUDE_STATUSLINE_CACHE_DIR;
  const real = {
    setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: globalThis.fetch,
  };
  const intervals = new Set(), timeouts = new Set(), savedIntervals = [], savedTimeouts = [], branches = [];
  const steps = [], failures = new Map(), contexts = [], tokenResolvers = [], fetches = [];
  const aborted = new Set(), killed = new Set();
  const cleanup = (step) => { steps.push(step); if (failures.has(step)) throw failures.get(step); };
  process.env.HOME = dir; process.env.CLAUDE_STATUSLINE_CACHE_DIR = dir;
  globalThis.setInterval = (callback) => {
    const timer = { callback, unref() {} };
    intervals.add(timer); savedIntervals.push(timer); return timer;
  };
  globalThis.clearInterval = (timer) => { intervals.delete(timer); cleanup("interval"); };
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms !== 5_000) return real.setTimeout(callback, ms, ...args);
    const timer = { callback };
    timeouts.add(timer); savedTimeouts.push(timer); return timer;
  };
  globalThis.clearTimeout = (timer) => {
    if (!savedTimeouts.includes(timer)) return real.clearTimeout(timer);
    timeouts.delete(timer); cleanup("timeout");
  };
  globalThis.fetch = async (...args) => { fetches.push(args); throw new Error("Unexpected quota fetch"); };
  const realAbort = AbortController.prototype.abort, realKill = ChildProcess.prototype.kill;
  let abortDepth = 0;
  const abortSpy = vi.spyOn(AbortController.prototype, "abort").mockImplementation(function (...args) {
    aborted.add(this);
    abortDepth++;
    try { realAbort.apply(this, args); }
    finally {
      abortDepth--;
      // Inject failures in footer-owned cleanup, not the reader's nested signal
      // listener (EventTarget rethrows listener failures out of band).
      if (abortDepth) steps.push("abort"); else cleanup("abort");
    }
  });
  const killSpy = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (...args) {
    killed.add(this); const result = realKill.apply(this, args); cleanup("child"); return result;
  });
  const h = host([], dir);
  class Editor {
    borderColor = (text) => text;
    renderTopBorder() { return "original-top"; }
    renderBottomBorder() { return "original-bottom"; }
  }
  const originalEditor = () => new Editor();
  h.editorFactory = originalEditor;
  h.ctx.getContextUsage = () => ({ tokens: 100000, percent: 50, contextWindow: 200000 });
  h.ctx.modelRegistry.getApiKeyForProvider = () => new Promise((resolve) => tokenResolvers.push(resolve));
  const { setFooter, getEditorComponent, setEditorComponent } = h.ctx.ui;
  h.ctx.ui.setFooter = (factory) => {
    if (!factory) cleanup("footer");
    setFooter(factory && ((tui, paint, data) => factory(tui, paint, {
      ...data,
      onBranchChange(callback) {
        branches.push(callback);
        const unsubscribe = data.onBranchChange(callback);
        return () => { cleanup("dispose"); unsubscribe(); };
      },
    })));
  };
  h.ctx.ui.getEditorComponent = () => { cleanup("getEditor"); return getEditorComponent(); };
  h.ctx.ui.setEditorComponent = (factory) => { cleanup("setEditor"); setEditorComponent(factory); };
  const newContext = () => {
    const state = { valid: true, reads: 0 };
    contexts.push(state);
    const ctx = new Proxy(h.ctx, {
      get(target, key, receiver) {
        state.reads++;
        if (!state.valid) throw new Error("invalidated ctx");
        return Reflect.get(target, key, receiver);
      },
    });
    return { ctx, state };
  };
  try {
    await run({ h, newContext, originalEditor, intervals, timeouts, savedIntervals, savedTimeouts, branches, steps, failures, aborted, killed, tokenResolvers, fetches });
  } finally {
    failures.clear();
    for (const state of contexts) state.valid = true;
    try { h.handlers.get("session_shutdown")({}, h.ctx); } finally {
      for (const resolve of tokenResolvers) resolve(undefined);
      await new Promise((resolve) => setImmediate(resolve));
      abortSpy.mockRestore(); killSpy.mockRestore();
      Object.assign(globalThis, real);
      for (const [key, value] of [["HOME", oldHome], ["CLAUDE_STATUSLINE_CACHE_DIR", oldCache]]) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }
}

function savedLifecycleCallbacks(f) {
  const factory = f.h.editorFactory, editor = factory(), footer = f.h.footer;
  const tick = f.savedIntervals.at(-1).callback;
  const branch = f.branches.at(-1);
  return () => {
    tick(); branch();
    assert.deepEqual(footer.render(120), []);
    footer.dispose();
    assert.equal(editor.renderTopBorder(10, 0), "original-top");
    assert.equal(editor.renderBottomBorder(10, 0), "original-bottom");
    const fallback = factory({ requestRender() {} }, { borderColor: (text) => text }, { matches: () => false });
    assert.equal(fallback.renderTopBorder(10, 0), "──────────");
  };
}

for (const fault of ["dispose", "footer", "all"]) {
  test(`shutdown completes remaining cleanup after ${fault} errors and leaves saved callbacks inert`, async () => {
    await withLifecycleHost(async (f) => {
      const { h, intervals, timeouts, steps, failures, aborted, killed } = f;
      const old = f.newContext();
      h.handlers.get("session_start")({}, old.ctx);
      const invokeSaved = savedLifecycleCallbacks(f);
      assert.equal(intervals.size, 2); assert.equal(timeouts.size, 1);
      const failing = fault === "all" ? ["abort", "child", "dispose", "footer"] : [fault];
      for (const step of failing) failures.set(step, new Error(`${step} failed`));
      steps.length = 0;
      const expectedSteps = ["interval", "interval", "abort", "abort", "child", "child", "child", "dispose", "footer"];
      const expectedErrors = expectedSteps.filter((step, index) => failures.has(step) &&
        (step !== "abort" || index === expectedSteps.lastIndexOf("abort"))).map((step) => failures.get(step));
      assert.throws(() => h.handlers.get("session_shutdown")({}, old.ctx), (error) => {
        if (expectedErrors.length === 1) assert.equal(error, expectedErrors[0]);
        else { assert.ok(error instanceof AggregateError); assert.deepEqual(error.errors, expectedErrors); }
        return true;
      });
      assert.deepEqual(steps, expectedSteps, "footer timers cancel and the reader is aborted before fallible UI cleanup");
      await settle();
      assert.deepEqual(steps, [...expectedSteps, "timeout"], "the shared reader releases its own deadline");
      assert.equal(intervals.size, 0); assert.equal(timeouts.size, 0);
      assert.equal(aborted.size, 2); assert.equal(killed.size, 3);

      old.state.valid = false;
      steps.length = 0;
      const reads = old.state.reads, paints = h.paints;
      assert.doesNotThrow(invokeSaved);
      assert.doesNotThrow(() => h.handlers.get("session_compact")({}, old.ctx));
      assert.doesNotThrow(() => h.handlers.get("session_shutdown")({}, old.ctx));
      assert.equal(old.state.reads, reads); assert.equal(h.paints, paints);
      assert.deepEqual(steps, [], "failed disposal and repeated shutdown are one-shot");
      failures.clear();
      const fresh = f.newContext();
      h.handlers.get("session_start")({}, fresh.ctx);
      const freshReads = fresh.state.reads, freshPaints = h.paints, freshAborts = aborted.size, freshKills = killed.size;
      steps.length = 0;
      assert.doesNotThrow(invokeSaved);
      assert.equal(old.state.reads, reads); assert.equal(fresh.state.reads, freshReads);
      assert.equal(h.paints, freshPaints); assert.equal(aborted.size, freshAborts); assert.equal(killed.size, freshKills);
      assert.deepEqual(steps, [], "retired footer callbacks cannot abort their old reader again");
      assert.equal(intervals.size, 2); assert.equal(timeouts.size, 1);
      assert.ok(h.footer.render(120).length > 0);
    });
  });
}

for (const invalidated of [false, true]) {
  test(`session_start activates a fresh context despite prior disposal failure${invalidated ? " and invalidated UI" : ""}`, async () => {
    await withLifecycleHost(async (f) => {
      const old = f.newContext();
      f.h.handlers.get("session_start")({}, old.ctx);
      const invokeSaved = savedLifecycleCallbacks(f);
      old.state.valid = !invalidated;
      const failure = new Error("prior disposal failed");
      f.failures.set("dispose", failure);
      f.steps.length = 0;
      const fresh = f.newContext();
      assert.doesNotThrow(() => f.h.handlers.get("session_start")({}, fresh.ctx));
      await settle();
      assert.equal(f.intervals.size, 2); assert.equal(f.timeouts.size, 1);
      assert.equal(f.aborted.size, 2); assert.equal(f.killed.size, 3);
      assert.equal(f.h.disposed, 0, "prior unsubscribe threw, but its local disposer detached first");
      assert.ok(f.h.footer.render(120).length > 0);
      const reads = old.state.reads, freshReads = fresh.state.reads, paints = f.h.paints, cleanupSteps = f.steps.slice();
      assert.doesNotThrow(invokeSaved);
      assert.equal(old.state.reads, reads); assert.equal(fresh.state.reads, freshReads); assert.equal(f.h.paints, paints);
      assert.deepEqual(f.steps, cleanupSteps);
      assert.deepEqual(f.steps.slice(0, 4), ["interval", "interval", "abort", "abort"]);
      f.failures.clear();
      f.h.handlers.get("session_shutdown")({}, fresh.ctx);
      await settle();
      assert.equal(f.intervals.size, 0); assert.equal(f.timeouts.size, 0);
      assert.equal(f.h.footer, undefined);
    });
  });
}

// Pi resets the editor after session_shutdown. Restoring the wrapped factory
// there made Pi build an editor from it at once, after its owners had shut down
// (pi-vim threw "session is no longer active" on every /clear).
test("shutdown leaves the editor component alone and the next start does not stack wrappers", async () => {
  await withLifecycleHost(async (f) => {
    let built = 0;
    f.h.editorFactory = () => { built++; return f.originalEditor(); };
    const inner = f.h.editorFactory;
    const old = f.newContext();
    f.h.handlers.get("session_start")({}, old.ctx);
    const wrapper = f.h.editorFactory;
    assert.notEqual(wrapper, inner);
    f.steps.length = 0;
    f.h.handlers.get("session_shutdown")({}, old.ctx);
    assert.ok(!f.steps.includes("getEditor") && !f.steps.includes("setEditor"), "shutdown does not touch the editor");
    assert.equal(f.h.editorFactory, wrapper);
    assert.equal(built, 0, "no editor is built from the outgoing factories");
    old.state.valid = false;
    const fresh = f.newContext();
    f.h.handlers.get("session_start")({}, fresh.ctx);
    const editor = f.h.editorFactory({ requestRender() {} }, { borderColor: (text) => text }, { matches: () => false });
    assert.equal(built, 1, "the fresh wrapper calls the original factory once, not a stale wrapper");
    assert.ok(editor);
  });
});

test("a saved editor wrapper never invokes a foreign factory bound to an invalidated context", async () => {
  await withLifecycleHost(async (f) => {
    const old = f.newContext();
    f.h.editorFactory = () => { old.ctx.getContextUsage(); return f.originalEditor(); };
    f.h.handlers.get("session_start")({}, old.ctx);
    const invokeSaved = savedLifecycleCallbacks(f);
    f.h.handlers.get("session_shutdown")({}, old.ctx);
    old.state.valid = false;
    const reads = old.state.reads;
    assert.doesNotThrow(invokeSaved);
    assert.equal(old.state.reads, reads);
    const fresh = f.newContext();
    f.h.handlers.get("session_start")({}, fresh.ctx);
    const freshReads = fresh.state.reads;
    assert.doesNotThrow(invokeSaved);
    assert.equal(old.state.reads, reads); assert.equal(fresh.state.reads, freshReads);
  });
});

test("an old OAuth lookup after reload cannot fetch or clear the fresh shared-reader deadline", async () => {
  await withLifecycleHost(async (f) => {
    const old = f.newContext();
    f.h.handlers.get("session_start")({}, old.ctx);
    const oldTimeout = f.savedTimeouts.at(-1);
    await settle(); // The shared reader invokes registry resolution in a microtask.
    f.h.handlers.get("session_shutdown")({}, old.ctx);
    old.state.valid = false;
    const fresh = f.newContext();
    f.h.handlers.get("session_start")({}, fresh.ctx);
    const currentTimeout = f.savedTimeouts.at(-1);
    f.tokenResolvers[0](jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "old-account" } }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.fetches, []);
    assert.equal(f.timeouts.size, 1); assert.ok(f.timeouts.has(currentTimeout));
    assert.ok(!f.timeouts.has(oldTimeout));
    assert.equal(f.intervals.size, 2);
    assert.equal(f.aborted.size, 2, "shutdown cancelled both footer and shared-reader controllers");
    currentTimeout.callback();
    await settle();
    assert.equal(f.aborted.size, 3, "the fresh reader's deadline remains independently owned");
    assert.equal(f.timeouts.size, 0);
    f.h.handlers.get("session_shutdown")({}, fresh.ctx);
    assert.equal(f.intervals.size, 0);
  });
});

test("normal repeated shutdown and reload leave fresh timers and no stale callbacks", async () => {
  await withLifecycleHost(async (f) => {
    const saved = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      const current = f.newContext();
      f.h.handlers.get("session_start")({}, current.ctx);
      assert.equal(f.intervals.size, 2); assert.equal(f.timeouts.size, 1);
      const reads = current.state.reads, paints = f.h.paints, aborts = f.aborted.size, cleanupSteps = f.steps.slice();
      for (const invoke of saved) assert.doesNotThrow(invoke);
      assert.equal(current.state.reads, reads); assert.equal(f.h.paints, paints); assert.equal(f.aborted.size, aborts);
      assert.deepEqual(f.steps, cleanupSteps);
      f.savedIntervals.at(-1).callback();
      assert.ok(current.state.reads > reads); assert.ok(f.h.paints > paints, "current timer still works");
      saved.push(savedLifecycleCallbacks(f));
      f.h.handlers.get("session_shutdown")({}, current.ctx);
      await settle();
      assert.equal(f.intervals.size, 0); assert.equal(f.timeouts.size, 0);
      assert.equal(f.h.footer, undefined);
      current.state.valid = false;
      const stoppedReads = current.state.reads, stoppedPaints = f.h.paints;
      assert.doesNotThrow(() => f.h.handlers.get("session_shutdown")({}, current.ctx));
      for (const invoke of saved) assert.doesNotThrow(invoke);
      assert.equal(current.state.reads, stoppedReads); assert.equal(f.h.paints, stoppedPaints);
      assert.equal(f.h.disposed, cycle + 1);
    }
  });
});

test("lifecycle: native fallback, mode persistence, provider isolation, reload and cleanup", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-lifecycle-"));
  const oldHome = process.env.HOME, oldXdg = process.env.XDG_CACHE_HOME;
  const oldTmux = process.env.TMUX;
  const oldHerdr = process.env.HERDR_ENV;
  process.env.HOME = dir; process.env.XDG_CACHE_HOME = dir; delete process.env.TMUX; delete process.env.HERDR_ENV;
  const timers = new Set();
  const realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (callback) => { const timer = { callback, unref() {} }; timers.add(timer); return timer; };
  globalThis.clearInterval = (timer) => { timers.delete(timer); };
  // No network: the usage endpoint is stubbed and each request is recorded.
  const realFetch = globalThis.fetch, fetches = [];
  const usedPercent = 25;
  globalThis.fetch = async (url, init) => {
    fetches.push({ url, headers: init.headers });
    return new Response(JSON.stringify(codexUsage(usedPercent, Date.now() + 30_000)), { status: 200 });
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  let h;
  try {
    h = syntheticCodex(host([], dir), "lifecycle-account");
    const configured = [
      { provider: "anthropic", id: "claude-opus-5-5" },
      { provider: "openai-codex", id: "gpt-6-astra" },
    ];
    h.ctx.modelRegistry.getAvailable = () => configured;
    h.ctx.modelRegistry.getProvider = (id) => ({ getModels: () => configured.filter((model) => model.provider === id) });
    h.statuses.set("plan", "PLAN mode");
    await h.handlers.get("session_start")({}, h.ctx);
    assert.equal(timers.size, 2, "the footer tick and the MCP poll");
    for (const variant of ["", "\ufe0e", "\ufe0f"]) {
      const status = `\x1b[36m\u{1f50c}${variant} MCP: 5 connected\x1b[39m`;
      h.statuses.set("mcp", status);
      await refreshFrame(h);
      const rendered = h.footer.render(120).join("\n");
      assert.match(rendered, /\uf1e6(?:\x1b\[[0-9;]*m)* \x1b\[36mMCP: 5 connected\x1b\[39m/, "the flat plug leads the row; color/text preserved");
      assert.doesNotMatch(rendered, /\u{1f50c}/u);
      assert.equal(h.statuses.get("mcp"), status, "presentation does not mutate the extension status");
      for (let width = 1; width <= 240; width++) {
        assert.ok(h.footer.render(width).every((row) => visibleWidth(row) <= width));
      }
    }
    assert.match(h.footer.render(120).join("\n"), /PLAN mode/);
    assert.match(h.footer.render(120)[0], /!/, "unmeasured Git state is not clean");
    assert.doesNotMatch(plain(h.footer.render(120)[1]), /\(auto\)/);
    assert.doesNotMatch(plain(h.footer.render(120)[1]), /\(auto\)/);
    await vi.waitFor(() => assert.equal(fetches.length, 1));
    assert.equal(fetches[0].url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(fetches[0].headers["chatgpt-account-id"], "lifecycle-account");
    assert.match(h.footer.render(120).join("\n"), /Codex\s+week 25% used · resets in 1d0h · gpt-reserve 0% used/);
    assert.doesNotMatch(h.footer.render(120).join("\n"), /Claude/);
    await h.handlers.get("after_provider_response")({ headers: {
      "x-codex-primary-used-percent": "45", "x-codex-primary-window-minutes": "10080" } }, h.ctx);
    await settle();
    assert.match(h.footer.render(120).join("\n"), /Codex\s+week 25% used.*gpt-reserve 0%/, "identity-free headers only refresh verified readings");
    for (const timer of timers) timer.callback();
    await settle();
    assert.equal(fetches.length, 1, "usage endpoint is throttled");
    await h.handlers.get("model_select")({}, h.ctx);
    assert.match(h.footer.render(120).join("\n"), /week 25%/, "account limits survive a model switch");
    await h.commands.get("status").handler("all", h.ctx);
    assert.match(h.footer.render(120).join("\n"), /Claude · limits unavailable/);
    await h.commands.get("status").handler("native", h.ctx);
    assert.equal(h.footer, undefined);
    assert.ok(h.disposed >= 2);
    await h.handlers.get("session_shutdown")({}, h.ctx);
    assert.equal(timers.size, 0);
    await h.handlers.get("session_start")({}, h.ctx);
    assert.equal(h.footer, undefined, "native mode restored from session state");
    assert.equal(timers.size, 2);
    await h.commands.get("status").handler("on", h.ctx);
    assert.ok(h.footer);
    h.ctx.model = { provider: "radius", id: "balanced", reasoning: false };
    await h.handlers.get("model_select")({}, h.ctx);
    assert.doesNotMatch(h.footer.render(120).join("\n"), /Claude|Codex|25%/);
    await h.commands.get("status").handler("all", h.ctx);
    assert.match(h.footer.render(120).join("\n"), /Claude · limits unavailable · \+1 more/, "/status all uses only one additional row in provider order");
    await h.commands.get("status").handler("on", h.ctx);
    h.entries.push({ type: "usage", usage: usage(4) });
    for (const timer of timers) timer.callback();
    assert.doesNotMatch(h.footer.render(120).join("\n"), /cost/);
    await vi.waitFor(() => assert.doesNotMatch(h.footer.render(120)[0], /!/));
    await h.commands.get("status").handler("details", h.ctx);
    const details = h.notices.at(-1);
    assert.match(details, /Context: unknown of 200k tokens; usage unknown/);
    assert.match(details, /Cache reuse: not measured/);
    assert.match(details, /Estimated session cost: \$4\.00/);
    assert.match(details, /Recorded tokens: 100 input, 20 output, 300 cache reads, 100 cache writes/);
    assert.match(details, /Tracked Git changes:/);
    assert.match(details, /Git status: outside a Git repository/);
    assert.match(details, /openai-codex \(Codex account\): week 25% used/, "details includes additional sources that cannot fit in the footer");
    await h.handlers.get("session_shutdown")({}, h.ctx);
    assert.equal(timers.size, 0); assert.equal(h.footer, undefined);
    const paints = h.paints;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(h.paints, paints, "late subprocess callbacks cannot repaint old UI");
  } finally {
    if (h) await h.handlers.get("session_shutdown")({}, h.ctx);
    globalThis.setInterval = realSetInterval; globalThis.clearInterval = realClearInterval;
    globalThis.fetch = realFetch;
    for (const [key, value] of [["HOME", oldHome], ["XDG_CACHE_HOME", oldXdg], ["TMUX", oldTmux], ["HERDR_ENV", oldHerdr]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude limits use Pi's own subscription login, with no Claude Code login, and response headers", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-claude-"));
  const oldCache = process.env.CLAUDE_STATUSLINE_CACHE_DIR, oldXdg = process.env.XDG_CACHE_HOME;
  process.env.CLAUDE_STATUSLINE_CACHE_DIR = dir; process.env.XDG_CACHE_HOME = dir;
  const realFetch = globalThis.fetch, fetches = [];
  const reset = new Date(Date.now() + 3 * 3600_000).toISOString();
  globalThis.fetch = async (url, init) => {
    fetches.push({ url, headers: init.headers });
    const body = JSON.stringify({ five_hour: { utilization: 20, resets_at: reset }, seven_day: { utilization: 40, resets_at: reset } });
    return new Response(body, { status: 200 });
  };
  let h;
  try {
    h = host([], dir);
    h.ctx.model = { provider: "anthropic", id: "claude-opus-5", contextWindow: 200000, reasoning: true };
    h.ctx.modelRegistry.getApiKeyForProvider = async (p) => p === "anthropic" ? "sk-ant-oat01-pi" : undefined;
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.equal(fetches.length, 1));
    assert.equal(fetches[0].url, "https://api.anthropic.com/api/oauth/usage");
    assert.equal(fetches[0].headers.Authorization, "Bearer sk-ant-oat01-pi");
    await vi.waitFor(() => assert.match(plain(h.footer.render(160).join("\n")), /Claude\s+5h 20% used.*week 40% used/));
    assert.doesNotMatch(plain(h.footer.render(160).join("\n")), /stale/);
    await h.handlers.get("after_provider_response")({ headers: {
      "anthropic-ratelimit-unified-7d-utilization": "0.45" } }, h.ctx);
    assert.match(plain(h.footer.render(160).join("\n")), /5h 20% used.*week 45% used/);
    // A later cache read must not roll back the newer header reading.
    await h.handlers.get("model_select")({}, h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fetches.length, 1, "the Pi usage cache is reused within its TTL");
    assert.match(plain(h.footer.render(160).join("\n")), /week 45% used/);
  } finally {
    if (h) await h.handlers.get("session_shutdown")({}, h.ctx);
    globalThis.fetch = realFetch;
    if (oldCache === undefined) delete process.env.CLAUDE_STATUSLINE_CACHE_DIR; else process.env.CLAUDE_STATUSLINE_CACHE_DIR = oldCache;
    if (oldXdg === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = oldXdg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex sessions share verified readings; identity-free events cannot update account data", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-codex-"));
  const oldXdg = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = dir;
  const realFetch = globalThis.fetch, fetches = [];
  globalThis.fetch = async (url, init) => {
    fetches.push({ url, headers: init.headers });
    return new Response(JSON.stringify(codexUsage(25, Date.now() + 30_000)), { status: 200 });
  };
  const hosts = [];
  try {
    const first = syntheticCodex(host([], dir), "shared-account"); hosts.push(first);
    await first.handlers.get("session_start")({}, first.ctx);
    await vi.waitFor(() => assert.match(first.footer.render(160).join("\n"), /Codex\s+week 25% used.*gpt-reserve 0%/));
    assert.equal(fetches.length, 1);
    await first.handlers.get("provider_stream_event")({ provider: "openai-codex", data: { type: "response.created" } }, first.ctx);
    await first.handlers.get("provider_stream_event")({ provider: "openai-codex", data: { type: "codex.rate_limits",
      rate_limits: { primary: { used_percent: 46, window_minutes: 10080, reset_at: Date.now() / 1000 + 86400 } }, additional_rate_limits: null } }, first.ctx);
    await settle();
    assert.match(first.footer.render(160).join("\n"), /Codex\s+week 25% used.*gpt-reserve 0%/, "an event cannot acquire the current account's identity");
    // A second session on the same account reads the shared verified reading.
    const second = syntheticCodex(host([], dir), "shared-account"); hosts.push(second);
    await second.handlers.get("session_start")({}, second.ctx);
    await vi.waitFor(() => assert.match(second.footer.render(160).join("\n"), /Codex\s+week 25% used.*gpt-reserve 0%/));
    assert.equal(fetches.length, 1, "the shared reading is fresh, so no second fetch");
  } finally {
    for (const h of hosts) await h.handlers.get("session_shutdown")({}, h.ctx);
    globalThis.fetch = realFetch;
    if (oldXdg === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = oldXdg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pi's actual extension loader accepts the source and registers only a command/events", async () => {
  const { loadExtensions } = await import(pathToFileURL(path.join(root, "dist/core/extensions/loader.js")));
  const loaded = await loadExtensions([entry], os.tmpdir());
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  assert.ok(loaded.extensions[0].commands.has("status"));
  assert.equal(loaded.extensions[0].tools.size, 0);
});

if (process.env.STATUS_PREVIEW === "1") {
  for (const width of [40, 60, 80, 120, 160]) {
    console.log(`\n--- ${width} columns ---\n${mod.renderFooter(fixture(), width, getThemeByName("light")).join("\n")}`);
  }
}

test("lifts accent halfway toward body text, keeping its hue, and leaves other tokens alone", () => {
  const seen = [];
  const styled = {
    colors: { accent: { kind: "rgb", r: 177, g: 147, b: 186 }, text: { kind: "rgb", r: 197, g: 200, b: 198 } },
    style: (text, { fg }) => { seen.push(fg); return `<${text}>`; },
    fg: (color, text) => `${color}:${text}`, bold: (text) => `*${text}*`,
  };
  const paint = mod.liftAccent(styled);
  assert.equal(paint.fg("accent", "x"), "<x>");
  assert.equal(paint.fg("muted", "x"), "muted:x");
  assert.equal(paint.bold("x"), "*x*");
  const [fg] = seen;
  assert.equal(fg.kind, "oklch");
  assert.ok(fg.l > 0.72 && fg.l < 0.83, `lightness ${fg.l} between accent and text`);
  assert.ok(Math.abs(fg.h - 316) < 5, `hue ${fg.h} kept`);
  // Themes without concrete colors (older pi, or indexed colors) keep their own accent.
  assert.equal(mod.liftAccent(theme), theme);
  assert.equal(mod.liftAccent({ ...styled, colors: { accent: { kind: "indexed", index: 5 }, text: styled.colors.text } }).fg("accent", "x"), "accent:x");
});

test("the editor borders carry the context gauge, keeping the editor's border color and scroll label", () => {
  const border = (text) => `<${text}>`;
  const row = mod.gaugeBorder(20, 25, { fg: (color, text) => `[${color}:${text}]`, bold: (t) => t }, border);
  assert.equal(row, `[accent:${"━".repeat(5)}]<${"─".repeat(15)}>`);
  const hot = plain(mod.gaugeBorder(20, 95, theme, (t) => t));
  assert.equal(hot, "━".repeat(19) + "─");
  const labeled = mod.gaugeBorder(30, 50, theme, (t) => t, " ↑ 3 more ");
  assert.equal(visibleWidth(labeled), 30);
  assert.match(labeled, /^━{10} ↑ 3 more ─{10}$/);
  assert.equal(visibleWidth(mod.gaugeBorder(8, 50, theme, (t) => t, " ↑ 3 more ")), 8);
  assert.equal(mod.gaugeBorder(10, 250, theme, (t) => t), "━".repeat(10));
});

test("border hooks fall back to the editor's own until a percentage is known", () => {
  class Editor {
    borderColor = (t) => t;
    renderTopBorder(width, hidden) { return `top${width}${hidden}`; }
    renderBottomBorder(width, hidden) { return `bottom${width}${hidden}`; }
  }
  const editor = new Editor();
  let used = null;
  assert.equal(mod.drawGaugeOnBorders(editor, () => used, () => theme), true);
  assert.equal(editor.renderTopBorder(10, 0), "top100");
  used = 50;
  assert.equal(editor.renderTopBorder(10, 0), "━━━━━─────");
  assert.match(editor.renderBottomBorder(20, 2), /↓ 2 more/);
  // Wrapping again (a new session) replaces the hooks instead of stacking them.
  mod.drawGaugeOnBorders(editor, () => null, () => theme);
  assert.equal(editor.renderBottomBorder(10, 1), "bottom101");
  assert.equal(mod.drawGaugeOnBorders({}, () => 50, () => theme), false);
});

test("the top border gauge keeps pi's embedded working status at its left", () => {
  class Editor {
    borderColor = (t) => t;
    embedWorkingStatus = true;
    workingStatusIndicator = undefined;
    renderTopBorder(width, hidden) { return `top${width}${hidden}`; }
    renderBottomBorder(width, hidden) { return `bottom${width}${hidden}`; }
  }
  const editor = new Editor();
  mod.drawGaugeOnBorders(editor, () => 50, () => theme);
  assert.equal(editor.renderTopBorder(10, 0), "━━━━━─────");
  editor.workingStatusIndicator = { renderInBorder: () => "* Working" };
  const line = editor.renderTopBorder(20, 0);
  assert.equal(visibleWidth(line), 20);
  assert.equal(line, "━━ * Working ───────");
  // Too narrow for the status beside the gauge: pi's own border.
  assert.equal(editor.renderTopBorder(12, 0), "top120");
  // A plain editor that does not embed the status keeps the gauge alone.
  editor.embedWorkingStatus = false;
  assert.equal(editor.renderTopBorder(10, 0), "━━━━━─────");
});

test("the context row drops its own gauge when the editor borders draw it", () => {
  const row = mod.renderFooter({ ...fixture(), borderGauge: true }, 160, theme)[2];
  assert.match(row, /Context\s+28% used/);
  assert.doesNotMatch(row, /[━─]/);
});

test("startup retains foreign usage status and tree navigation restores destination preferences", async () => {
  const entries = [{ type: "custom", customType: "personal-status-footer", data: { enabled: false, showAll: false } }];
  const h = host(entries);
  h.ctx.model = { provider: "test", id: "test", contextWindow: 1000 };
  h.statuses.set("usage", "Another producer's usage notice");
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    assert.equal(h.statuses.get("usage"), "Another producer's usage notice");
    assert.equal(h.footer, undefined);
    h.ctx.sessionManager.getBranch = () => [];
    await h.handlers.get("session_tree")({}, h.ctx);
    assert.ok(h.footer, "destination branch without an override restores suite footer");
    h.ctx.sessionManager.getBranch = () => entries;
    await h.handlers.get("session_tree")({}, h.ctx);
    assert.equal(h.footer, undefined, "destination branch with native override uses native footer");
    assert.equal(h.statuses.get("usage"), "Another producer's usage notice");
  } finally { await h.handlers.get("session_shutdown")({}, h.ctx); }
});

test("wraps the installed editor once per session instead of replacing it", async () => {
  const h = host();
  class Editor {
    borderColor = (t) => t;
    renderTopBorder() { return "vim-top"; }
    renderBottomBorder() { return "vim-bottom"; }
  }
  let built = 0;
  h.editorFactory = () => { built++; return new Editor(); };
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await h.handlers.get("session_start")({}, h.ctx);
    const editor = h.editorFactory();
    assert.equal(built, 1);
    assert.ok(editor instanceof Editor);
    assert.equal(editor.renderTopBorder(10, 0), "vim-top"); // context unknown
    h.ctx.getContextUsage = () => ({ tokens: 100000, percent: 50, contextWindow: 200000 });
    assert.equal(plain(editor.renderTopBorder(10, 0)), "━━━━━─────");
  } finally { await h.handlers.get("session_shutdown")?.({}, h.ctx); }
});

test("working-row text: tokens with thousands separators, elapsed after the threshold, pi's default otherwise", () => {
  assert.equal(mod.formatElapsed(0), "0s");
  assert.equal(mod.formatElapsed(999), "0s");
  assert.equal(mod.formatElapsed(12_400), "12s");
  assert.equal(mod.formatElapsed(123_000), "2m 3s");
  assert.equal(mod.formatElapsed(3_723_000), "1h 2m 3s");
  assert.equal(mod.workingMessage(0, 0), undefined, "nothing to add leaves pi's own message");
  assert.equal(mod.workingMessage(0, 2_999), undefined);
  assert.equal(mod.workingMessage(0, 3_000), "Working (3s)");
  assert.equal(mod.workingMessage(1234, 0), "Working (\u2193 1,234 tokens \u00b7 0s)", "any tokens bring the timer along");
  assert.equal(mod.workingMessage(5, 12_000), "Working (\u2193 5 tokens \u00b7 12s)");
  assert.equal(mod.workingMessage(1, 0), "Working (\u2193 1 token \u00b7 0s)");
  assert.doesNotMatch(mod.workingMessage(5, 12_000), /\(.*\(/, "no nested parentheses");
});

test("working-row tokens: a chars/4 estimate of text, thinking and tool arguments, or the provider's count when larger", () => {
  const stats = new mod.WorkingStats();
  const partial = (usage) => ({ content: [], usage });
  assert.equal(stats.tokens(), 0);
  stats.apply({ type: "start", partial: partial() });
  stats.apply({ type: "thinking_start", contentIndex: 0, partial: partial() });
  stats.apply({ type: "thinking_delta", contentIndex: 0, delta: "12345678", partial: partial() });
  assert.equal(stats.tokens(), 2, "thinking counts");
  stats.apply({ type: "text_start", contentIndex: 2, partial: partial() });
  stats.apply({ type: "text_delta", contentIndex: 2, delta: "abcd", partial: partial() });
  assert.equal(stats.tokens(), 3, "a tool call at index 1 leaves a sparse hole");
  stats.apply({ type: "text_end", contentIndex: 2, content: "abcdefgh", partial: partial() });
  assert.equal(stats.tokens(), 4, "the final text replaces the deltas instead of adding to them");
  stats.apply({ type: "toolcall_start", contentIndex: 3, partial: partial({ output: 0 }) });
  stats.apply({ type: "toolcall_delta", contentIndex: 3, delta: "{\"a\":\"", partial: partial({ output: 0 }) });
  assert.equal(stats.tokens(), 6, "tool arguments count; zero usage keeps the estimate");
  stats.apply({ type: "toolcall_end", contentIndex: 3, toolCall: { type: "toolCall", id: "t", name: "w", arguments: { a: "1234" } }, partial: partial({ output: 3 }) });
  assert.equal(stats.tokens(), 7, "the final arguments replace the deltas, and a smaller provider placeholder (Anthropic's message_start) does not hide the estimate");
  stats.apply({ type: "toolcall_delta", contentIndex: 4, delta: "{}", partial: partial({ output: 1234.4 }) });
  assert.equal(stats.tokens(), 1234, "a larger provider count wins");
  stats.apply({ type: "text_delta", contentIndex: 2, delta: "more", partial: partial() });
  assert.equal(stats.tokens(), 1234, "and is not lost on an update without usage");
  stats.apply({ type: "done", reason: "stop", message: { content: [{ type: "text", text: "x".repeat(40) }, { type: "thinking", thinking: "y".repeat(8) }], usage: { output: 0 } } });
  assert.equal(stats.tokens(), 12, "done restarts from the final message");
  stats.apply({ type: "start", partial: { content: [{ type: "toolCall", id: "t", name: "w", arguments: { a: "x".repeat(394) } }], usage: {} } });
  assert.equal(stats.tokens(), 101, "a resumed tool call counts its arguments");
  stats.apply({ type: "error", reason: "aborted", error: { content: [], usage: {} } });
  assert.equal(stats.tokens(), 0);
  stats.apply({ type: "start", partial: { content: [{ type: "text", text: "12345678" }], usage: { output: 9 } } });
  assert.equal(stats.tokens(), 9, "a resumed partial restores both the estimate and the usage");
  stats.reset();
  assert.equal(stats.tokens(), 0);
});

test("working row drives pi's indicator only while a run streams, and restores the default on every exit", async () => {
  const clock = vi.spyOn(Date, "now");
  let t = now;
  clock.mockImplementation(() => t);
  const h = host();
  const partial = (text, output) => ({ content: [{ type: "text", text }], usage: output === undefined ? {} : { output } });
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await h.handlers.get("before_agent_start")({}, h.ctx);
    await h.handlers.get("turn_start")({}, h.ctx);
    assert.deepEqual(h.workingMessages, [], "no tokens and under the threshold: pi's own message stays");
    t += 1_000;
    await h.handlers.get("message_update")({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x".repeat(12), partial: partial("x".repeat(12)) } }, h.ctx);
    assert.deepEqual(h.workingMessages, ["Working (\u2193 3 tokens \u00b7 1s)"]);
    await h.handlers.get("message_update")({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "", partial: partial("x".repeat(12)) } }, h.ctx);
    assert.equal(h.workingMessages.length, 1, "an unchanged message is not re-sent");
    t += 11_000;
    await h.handlers.get("message_update")({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "y", partial: partial("x".repeat(13), 1234) } }, h.ctx);
    assert.equal(h.workingMessages.at(-1), "Working (\u2193 1,234 tokens \u00b7 12s)", "provider usage replaces the estimate; elapsed counts from the agent start");
    await h.handlers.get("turn_end")({}, h.ctx);
    assert.equal(h.workingMessages.at(-1), undefined, "the turn's end restores pi's default at once");
    assert.equal(h.workingMessages.length, 3);
    // The second turn of the same run keeps the run's clock and starts a fresh token count.
    t += 4_000;
    await h.handlers.get("turn_start")({}, h.ctx);
    assert.equal(h.workingMessages.at(-1), "Working (16s)", "past the threshold the timer shows alone");
    await h.handlers.get("agent_end")({}, h.ctx);
    assert.equal(h.workingMessages.at(-1), undefined);
    assert.equal(h.workingMessages.length, 5);
    // A new run starts its clock over.
    await h.handlers.get("before_agent_start")({}, h.ctx);
    await h.handlers.get("turn_start")({}, h.ctx);
    assert.equal(h.workingMessages.length, 5);
    await h.handlers.get("message_update")({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "zzzz", partial: partial("zzzz") } }, h.ctx);
    assert.equal(h.workingMessages.at(-1), "Working (\u2193 1 token \u00b7 0s)");
    // Turning the row off mid-run restores pi's message and stays off across a reload.
    await h.commands.get("status").handler("working off", h.ctx);
    assert.equal(h.workingMessages.at(-1), undefined);
    assert.match(h.notices.at(-1), /Working row disabled/);
    const sent = h.workingMessages.length;
    await h.handlers.get("message_update")({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "zzzz", partial: partial("zzzzzzzz") } }, h.ctx);
    await h.handlers.get("turn_end")({}, h.ctx);
    assert.equal(h.workingMessages.length, sent, "disabled: pi's indicator is left alone");
    assert.deepEqual(h.entries.at(-1).data, { enabled: true, showAll: false, working: false, mcp: true });
    await h.handlers.get("session_shutdown")({}, h.ctx);
    await h.handlers.get("session_start")({}, h.ctx);
    await h.handlers.get("before_agent_start")({}, h.ctx);
    await h.handlers.get("turn_start")({}, h.ctx);
    await h.handlers.get("message_update")({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "zzzz", partial: partial("zzzz") } }, h.ctx);
    assert.equal(h.workingMessages.length, sent, "the preference survives reload");
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /Working row: off/);
    await h.commands.get("status").handler("working on", h.ctx);
    await h.handlers.get("turn_end")({}, h.ctx);
    await h.handlers.get("turn_start")({}, h.ctx);
    await h.handlers.get("message_update")({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "zzzz", partial: partial("zzzz") } }, h.ctx);
    assert.equal(h.workingMessages.at(-1), "Working (\u2193 1 token \u00b7 0s)", "the next turn after re-enabling shows again");
    // Shutdown mid-run also restores pi's message.
    await h.handlers.get("session_shutdown")({}, h.ctx);
    assert.equal(h.workingMessages.at(-1), undefined);
    await h.commands.get("status").handler("bogus", h.ctx);
    assert.match(h.notices.at(-1), /working on\|off\|mcp on\|off/);
  } finally {
    clock.mockRestore();
    await h.handlers.get("session_shutdown")?.({}, h.ctx);
  }
});

test("MCP counting: namespaces, hidden tools, built-in source precedence, name normalization and /mcp ownership", () => {
  assert.equal(mod.mcpNamespaceServer("mcp__docs"), "docs");
  assert.equal(mod.mcpNamespaceServer("mcp__"), undefined);
  assert.equal(mod.mcpNamespaceServer("other"), undefined);
  assert.equal(mod.normalizeMcpServerName(" my-db "), "my_db");
  const builtin = { path: "builtin:mcp" }, foreign = { path: "/x/pi-mcp-adapter/index.ts" };
  const tool = (namespace, sourceInfo, exposure = "codemode") => ({ namespace: { name: namespace }, sourceInfo, exposure });
  assert.deepEqual(mod.connectedMcpServers([
    tool("mcp__docs", builtin), tool("mcp__docs", builtin, "direct"), tool("mcp__my_db", builtin),
    tool("mcp__secret", builtin, "hidden"), tool("mcp__adapter", foreign), { name: "read", sourceInfo: builtin },
  ]), ["docs", "my_db"]);
  assert.deepEqual(mod.connectedMcpServers([tool("mcp__a", foreign), tool("mcp__b", { path: undefined })]), ["a", "b"], "without a built-in source the namespace decides");
  assert.deepEqual(mod.connectedMcpServers([]), []);
  assert.deepEqual(mod.countMcp(["docs", "my_db"], ["docs", "my-db", "off"]), { connected: 2, total: 3 });
  assert.deepEqual(mod.countMcp(["stray"], []), { connected: 1, total: 1 }, "a connected server missing from mcp.json still counts");
  assert.equal(mod.countMcp([], []), undefined);
  assert.equal(mod.formatMcpChip(mod.countMcp(["a"], ["a", "b"])), "MCP 1/2");
  assert.deepEqual(mod.registeredMcpNames([{ name: "a", config: {} }, { name: "b", config: { enabled: false } }]), ["a"], "extension-registered servers count unless disabled");
  assert.deepEqual(mod.countMcp([], ["docs", "a"]), { connected: 0, total: 2 });
  assert.equal(mod.formatMcpChip(undefined), undefined);
  assert.equal(mod.builtinMcpOwnsCommand([{ name: "mcp", sourceInfo: builtin }, { name: "status", sourceInfo: foreign }]), true);
  assert.equal(mod.builtinMcpOwnsCommand([{ name: "mcp", sourceInfo: builtin }, { name: "mcp", sourceInfo: foreign }]), false, "a takeover of /mcp yields");
  assert.equal(mod.builtinMcpOwnsCommand([]), false, "no /mcp at all means no built-in MCP");
});

test("MCP configuration: enabled entries from the user file and the trusted project's, cached by mtime", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-mcp-"));
  try {
    const reader = new mod.McpConfigReader();
    const file = path.join(dir, "mcp.json");
    assert.equal(await reader.read(file), undefined, "missing file");
    await writeFile(file, "{not json");
    assert.equal(await reader.read(file), undefined, "broken file");
    await writeFile(file, JSON.stringify({ mcpServers: { docs: { url: "https://x" }, "my-db": { command: "db" }, off: { enabled: false }, bad: null, list: [] } }));
    assert.deepEqual(await reader.read(file), ["docs", "my-db"]);
    await mkdir(path.join(dir, "project", ".pi"), { recursive: true });
    await writeFile(path.join(dir, "project", ".pi", "mcp.json"), JSON.stringify({ mcpServers: { docs: {}, local: {} } }));
    assert.deepEqual(await reader.configured({ agentDir: dir, cwd: path.join(dir, "project"), projectTrusted: false }), ["docs", "my-db"]);
    assert.deepEqual(await reader.configured({ agentDir: dir, cwd: path.join(dir, "project"), projectTrusted: true }), ["docs", "my-db", "docs", "local"]);
    assert.deepEqual(mod.countMcp([], await reader.configured({ agentDir: dir, cwd: path.join(dir, "project"), projectTrusted: true })), { connected: 0, total: 3 }, "a project override of a global server counts once");
    assert.deepEqual(await reader.configured({ agentDir: dir, cwd: path.join(dir, "elsewhere"), projectTrusted: true }), ["docs", "my-db"], "no project file is fine");
    const { utimes } = await import("node:fs/promises");
    await writeFile(file, JSON.stringify({ mcpServers: { only: {} } }));
    await utimes(file, new Date(now), new Date(now));
    assert.deepEqual(await reader.read(file), ["only"]);
    await writeFile(file, JSON.stringify({ mcpServers: { changed: {} } }));
    await utimes(file, new Date(now), new Date(now));
    assert.deepEqual(await reader.read(file), ["only"], "an unchanged mtime serves the cached names");
    await utimes(file, new Date(now + 1000), new Date(now + 1000));
    assert.deepEqual(await reader.read(file), ["changed"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("MCP chip: built-in servers on the context row, yielding to a published mcp status, project trust and /status mcp", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-mcp-chip-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const project = path.join(dir, "project");
  await mkdir(path.join(project, ".pi"), { recursive: true });
  await writeFile(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: { docs: {}, "my-db": {}, off: { enabled: false } } }));
  await writeFile(path.join(project, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { local: {} } }));
  const h = host([], project);
  const tool = (namespace, exposure = "codemode") => ({ namespace: { name: namespace }, sourceInfo: { path: "builtin:mcp" }, exposure });
  const statusRow = (width = 120) => h.footer.render(width).map(plain).find((row) => /Context/.test(row)) ?? "";
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.doesNotMatch(statusRow(), /MCP/, "no /mcp command: pi's built-in MCP is not loaded");
    h.commandInfos.push({ name: "mcp", sourceInfo: { path: "builtin:mcp" } });
    await h.handlers.get("agent_settled")({}, h.ctx);
    await vi.waitFor(() => assert.match(statusRow(), /Context .* \u00b7 \uf1e6 MCP 0\/2$/), "configured but nothing connected yet");
    h.tools.push(tool("mcp__docs"), tool("mcp__docs", "direct"), tool("mcp__my_db"), tool("mcp__hidden", "hidden"));
    await h.handlers.get("mcp_servers_change")({}, h.ctx);
    await vi.waitFor(() => assert.match(statusRow(), /Context .* \u00b7 \uf1e6 MCP 2\/2$/));
    assert.equal(h.footer.render(120).filter((row) => /MCP/.test(row)).length, 1);
    for (let width = 1; width <= 240; width++) assert.ok(h.footer.render(width).every((row) => visibleWidth(row) <= width));
    h.trusted = true;
    await h.handlers.get("agent_settled")({}, h.ctx);
    await vi.waitFor(() => assert.match(statusRow(), /MCP 2\/3$/), "the trusted project's file adds its servers");
    h.statuses.set("plan", "PLAN mode");
    await refreshFrame(h);
    assert.match(statusRow(), /Context .* \u00b7 \uf1e6 MCP 2\/3$/, "the chip stays on the context row");
    assert.ok(h.footer.render(120).map(plain).some((row) => /^ \S+  PLAN mode$/.test(row)), "other statuses keep their own row");
    h.statuses.set("mcp", "\u{1f50c} MCP: 5 connected");
    await refreshFrame(h);
    assert.match(statusRow(), /Context .* \u00b7 \uf1e6 MCP: 5 connected$/, "another extension's mcp status replaces the chip");
    assert.equal(h.footer.render(120).filter((row) => /MCP/.test(row)).length, 1);
    h.statuses.delete("mcp"); h.statuses.delete("plan");
    await h.commands.get("status").handler("mcp off", h.ctx);
    assert.doesNotMatch(statusRow(), /MCP/);
    assert.match(h.notices.at(-1), /MCP chip disabled/);
    assert.deepEqual(h.entries.at(-1).data, { enabled: true, showAll: false, working: true, mcp: false });
    await h.handlers.get("session_shutdown")({}, h.ctx);
    await h.handlers.get("session_start")({}, h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.doesNotMatch(statusRow(), /MCP/, "the preference survives reload");
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /MCP chip: off/);
    await h.commands.get("status").handler("mcp on", h.ctx);
    await vi.waitFor(() => assert.match(statusRow(), /MCP 2\/3$/));
    h.commandInfos.push({ name: "mcp", sourceInfo: { path: "/elsewhere/pi-mcp-adapter.ts" } });
    await h.handlers.get("agent_settled")({}, h.ctx);
    await vi.waitFor(() => assert.doesNotMatch(statusRow(), /MCP/), "an extension that took over /mcp owns the chip");
  } finally {
    await h.handlers.get("session_shutdown")?.({}, h.ctx);
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the MCP chip renders with the companion label style and warns on a shortfall", () => {
  const paint = { fg: (color, text) => `<${color}>${text}</${color}>`, bold: (text) => text };
  // Painted markup counts toward the width, hence the wide terminal.
  const render = (extra) => mod.renderFooter({ ...fixture(), ...extra }, 300, paint).map((row) => row.trim());
  const contextRow = (extra) => render(extra).find((row) => row.includes("<muted>Context</muted>")) ?? "";
  assert.ok(contextRow({ mcp: { connected: 2, total: 2 } }).endsWith("<dim> \u00b7 </dim><dim>\uf1e6</dim> <muted>MCP</muted> 2/2"));
  assert.ok(contextRow({ mcp: { connected: 1, total: 3 } }).endsWith("<dim> \u00b7 </dim><dim>\uf1e6</dim> <muted>MCP</muted> <warning>1/3</warning>"));
  assert.ok(!render({}).some((row) => /MCP/.test(row)));
  const withSkills = render({ mcp: { connected: 2, total: 2 }, skills: 7, statuses: ["Gate off"] });
  assert.ok(withSkills.find((row) => row.includes("Context")).endsWith("<dim>\uf1e6</dim> <muted>MCP</muted> 2/2<dim> \u00b7 </dim><dim>\uf0d0</dim> <muted>Skills</muted> 7"));
  assert.ok(withSkills.includes("<dim>\uf510</dim>  Gate off"), "other notices keep their own row");
  assert.ok(contextRow({ skills: 3 }).endsWith("<dim> \u00b7 </dim><dim>\uf0d0</dim> <muted>Skills</muted> 3"), "skills show without MCP");
  assert.ok(!render({ skills: 0 }).some((row) => /Skills/.test(row)));
  for (const name of ["light", "dark"]) {
    for (let width = 1; width <= 240; width++) {
      assert.ok(mod.renderFooter({ ...fixture(), mcp: { connected: 1, total: 3 }, statuses: ["Gate off"] }, width, getThemeByName(name)).every((row) => visibleWidth(row) <= width));
    }
  }
});

test("the permission mode gets its own row in its color; plan runs point at /planners", () => {
  const absorbed = mod.absorbStatuses(new Map([
    ["permission-mode", "⏵⏵ accept edits on (shift+tab to cycle)"],
    ["plan", "plan: A working · B cut off (resume in /planners) (/planners)"],
  ]), { claudeRow: false });
  assert.deepEqual(absorbed.mode, { kind: "acceptEdits", label: "\u{f0211} accept edits on", key: "shift+tab" });
  assert.deepEqual(absorbed.rest, ["Plan A working · B cut off · resume in /planners · /planners"]);
  const s = { ...fixture(), mode: absorbed.mode, statuses: absorbed.rest };
  const rows = mod.renderFooter(s, 160, theme).map(plain);
  assert.match(rows[1], /opus-5\.5 · \uee9c reasoning xhigh$/);
  assert.match(rows[2], /accept edits \(legacy\) · shift\+tab$/);
  // The gate's tally follows the mode on its row.
  const gated = { ...s, statuses: ["Gate 2 auto · 0 pushed back · 1 asked"] };
  const auto = { ...gated, mode: mod.parseModeStatus("⏵⏵ auto mode on (shift+tab to cycle)") };
  const autoRows = mod.renderFooter(auto, 160, theme).map(plain);
  assert.match(autoRows[2], /auto · Gate 2 auto · 0 pushed back · 1 asked · shift\+tab$/);
  assert.equal(autoRows.filter((r) => r.includes("Gate")).length, 1);
  assert.equal(mod.parseModeStatus("⏸ plan mode on").kind, "plan");
  assert.equal(mod.parseModeStatus("⏸ plan mode on").label, "\u{f03e4} plan mode on");
  assert.equal(visibleWidth(mod.ICONS.paused), visibleWidth(mod.ICONS.running));
  assert.equal(mod.parseModeStatus("⏸ chat mode on (shift+tab to cycle)").kind, "chat");
  assert.equal(mod.parseModeStatus("⏵⏵ yolo mode on (shift+tab to cycle)").kind, "bypass");
  assert.equal(mod.parseModeStatus("⏵⏵ bypass permissions on").kind, "bypass");
  assert.equal(mod.parseModeStatus("⏸ manual (legacy) mode on").kind, "manual");
  assert.equal(mod.parseModeStatus("⏵⏵ accept edits (legacy) on").kind, "acceptEdits");
  assert.equal(mod.parseModeStatus("plan mode please"), undefined);
  assert.deepEqual(mod.absorbStatuses(new Map([["permission-mode", "something else"]]), { claudeRow: false }).rest, ["something else"]);
});

test("permission prompting is exact, optional, and prioritized on the approvals row", () => {
  const absorb = text => mod.absorbStatuses(new Map(text === undefined ? [] : [["permission-prompting", text]]), { claudeRow: false });
  assert.equal(absorb(undefined).permissionPrompts, undefined);
  for (const text of ["permission prompts: maybe", "permission prompts: ON", "permission prompts: on extra"]) {
    assert.deepEqual(absorb(text), { rest: [text] });
  }
  for (const disposition of ["on", "off"]) {
    const a = absorb(`permission prompts: ${disposition}`);
    assert.deepEqual(a, { permissionPrompts: disposition, rest: [] });
    for (const width of [46, 120, 180]) {
      const s = { ...fixture(), ...a, statuses: ["Gate 100 auto · 200 pushed back · 300 asked"],
        workflow: { kind: "work" }, mode: mod.parseModeStatus("⏵⏵ auto mode on (alt+a to cycle)"),
        actions: { "approvals.open": {} } };
      const rows = mod.renderFooter(s, width, theme).map(plain);
      const row = rows.find(line => line.includes(`prompts ${disposition}`));
      assert.ok(row && row.includes("auto"), `${width}: ${rows.join("\n")}`);
      assert.ok(rows.every(line => visibleWidth(line) <= width));
      assert.equal(mod.renderFooter({ ...s, compact: true }, width, theme).length, 1);
      assert.doesNotMatch(mod.renderFooter({ ...s, compact: true }, width, theme).map(plain).join("\n"), /prompts (on|off)/);
      const absent = mod.renderFooter({ ...s, mode: undefined }, width, theme).map(plain);
      assert.ok(!absent.some(line => line.includes(`prompts ${disposition}`)));
    }
    const roles = [];
    mod.renderFooter({ ...fixture(), ...a, statuses: [], mode: mod.parseModeStatus("⏵⏵ auto mode on") }, 120, { fg: (role, text) => { roles.push([role, text]); return text; }, bold: text => text });
    assert.ok(roles.some(([role, text]) => role === (disposition === "off" ? "warning" : "muted") && text === `prompts ${disposition}`));
  }
  assert.ok(!mod.renderFooter({ ...fixture(), mode: mod.parseModeStatus("⏵⏵ auto mode on") }, 120, theme).map(plain).some(line => line.includes("prompts")));
});

test("the removed plan-exec status is no longer absorbed and never draws a workflow", () => {
  const absorbed = mod.absorbStatuses(new Map([
    ["permission-mode", "⏵⏵ auto mode on (shift+tab to cycle)"],
    ["plan-exec", "exec mode on · review 2"],
  ]), { claudeRow: false });
  assert.equal(absorbed.exec, undefined);
  assert.deepEqual(absorbed.rest, ["exec mode on · review 2"]);
  assert.equal(absorbed.workflow, undefined);
  assert.equal(mod.parseWorkflowStatus("workflow: exec"), undefined);
});

test("independent axes cover all workflows and approvals at phone and desktop widths", () => {
  assert.equal(mod.ICONS.workflow, "\uf0e8");
  assert.equal(mod.ICONS.gate, "\uf510");
  assert.notEqual(mod.ICONS.workflow, mod.ICONS.gate);
  assert.equal(visibleWidth(mod.ICONS.workflow), 1);
  assert.equal(visibleWidth(mod.ICONS.gate), 1);
  for (const workflow of ["work", "chat", "plan"]) for (const approval of ["auto", "yolo"]) {
    const absorbed = mod.absorbStatuses(new Map([
      ["workflow-mode", `workflow: ${workflow} (shift+tab to cycle)`],
      ["permission-mode", `⏵⏵ ${approval} mode on (alt+a to cycle)`],
      ["tool-gate", "gate: 2 auto · 0 pushed back · 1 asked"],
    ]), { claudeRow: false });
    const s = { ...fixture(), ...absorbed, statuses: absorbed.rest };
    for (const width of [46, 120]) {
      const rows = mod.renderFooter(s, width, theme).map(plain);
      assert.ok(rows[2].trimStart().startsWith(`${mod.ICONS.workflow} `), rows[2]);
      assert.ok(rows[3].trimStart().startsWith(`${mod.ICONS.gate} `), rows[3]);
      assert.ok(rows[2].includes(workflow), rows[2]);
      assert.match(rows[3], new RegExp(`${approval}`));
      assert.ok(rows.every(row => visibleWidth(row) <= width));
      assert.equal(rows.filter(row => row.includes("Gate")).length, 1);
      if (width === 120) {
        assert.match(rows[2], /shift\+tab/);
        assert.match(rows[3], /alt\+a/);
        assert.ok(rows[2].includes({ work: "edits and actions", chat: "read-only discussion", plan: "research and plan only" }[workflow]), rows[2]);
      }
      assert.equal(rows.length, mod.renderFooter(fixture(), width, theme).length + 2);
      assert.equal(rows.filter(row => row.includes(workflow)).length, 1);
      assert.doesNotMatch(rows.join("\n"), /Workflow ·|workflow:|mode on|to cycle/);
      const compact = mod.renderFooter({ ...s, compact: true }, width, theme).map(plain);
      assert.equal(compact.length, 1);
      assert.ok(compact[0].includes(workflow), compact[0]);
      assert.ok(visibleWidth(compact[0]) <= width);
    }
    const roles = [], bold = [];
    const paint = {
      fg: (role, text) => { roles.push([role, text]); return text; },
      bold: text => { bold.push(text); return text; },
    };
    for (const compact of [false, true]) {
      roles.length = bold.length = 0;
      mod.renderFooter({ ...s, compact }, 120, paint);
      const badge = workflow;
      const role = { work: "success", chat: "thinkingLow", plan: "customMessageLabel" }[workflow];
      assert.ok(roles.some(([r, text]) => r === role && text === badge), `${workflow}: ${role}`);
      assert.ok(bold.includes(badge), `${workflow} badge is bold`);
      if (!compact) assert.ok(roles.some(([r, text]) => r === (approval === "yolo" ? "error" : "warning") && text === approval));
    }
  }
});

test("compact workflow badges survive long identity and activity content", () => {
  for (const kind of ["work", "chat", "plan"]) {
    const s = { ...fixture(), compact: true, workflow: { kind },
      model: "a-model-with-a-very-long-name-".repeat(10), sessionName: "long session ".repeat(30),
      phase: "working ".repeat(30), statuses: ["notice ".repeat(30)] };
    s.git.project = "日本語project".repeat(30);
    s.git.branch = "feature/very-long-branch-".repeat(30);
    for (const name of ["light", "dark"]) for (const width of [46, 120]) {
      const rows = mod.renderFooter(s, width, getThemeByName(name));
      assert.equal(rows.length, 1);
      assert.ok(plain(rows[0]).includes(kind), plain(rows[0]));
      assert.ok(visibleWidth(rows[0]) <= width);
      assert.doesNotMatch(plain(rows[0]), /[\r\n\t]/);
    }
  }
});

test("legacy workflow fallback never invents approvals; and the explicit workflow wins", () => {
  const absorb = entries => mod.absorbStatuses(new Map(entries), { claudeRow: false });
  for (const kind of ["chat", "plan"]) {
    const legacy = absorb([["permission-mode", `⏸ ${kind} mode on (ctrl+w to cycle)`]]);
    assert.deepEqual(legacy.workflow, { kind, key: "ctrl+w" });
    assert.equal(legacy.mode, undefined);
    const explicit = absorb([["workflow-mode", "workflow: work (alt+w to cycle)"], ["permission-mode", `⏸ ${kind} mode on`]]);
    assert.deepEqual(explicit.workflow, { kind: "work", key: "alt+w" });
    const rows = mod.renderFooter({ ...fixture(), ...legacy, statuses: legacy.rest }, 120, theme).map(plain);
    assert.match(rows[2], /\b(chat|plan)\b.*ctrl\+w/);
    assert.ok(!rows.some(row => row.includes(mod.ICONS.gate)));
  }
  for (const entries of [[], [["workflow-mode", "workflow: plan"]]]) {
    const a = absorb(entries);
    for (const width of [46, 120]) {
      const rows = mod.renderFooter({ ...fixture(), ...a, statuses: a.rest }, width, theme).map(plain);
      assert.ok(!rows.some(row => row.includes(mod.ICONS.gate)));
      if (entries.length) assert.match(rows[2], /\bplan\b/);
      else assert.ok(!rows.some(row => /\b(work|chat|plan)\b/.test(row)));
      if (entries.length) assert.ok(rows[2].trimStart().startsWith(`${mod.ICONS.workflow} `), rows[2]);
      assert.ok(rows.every(row => visibleWidth(row) <= width));
      assert.equal(mod.renderFooter({ ...fixture(), ...a, statuses: a.rest, compact: true }, width, theme).length, 1);
    }
  }
  const a = absorb([["permission-mode", "⏵⏵ auto mode on (ctrl+a to cycle)"]]);
  const rows = mod.renderFooter({ ...fixture(), ...a, statuses: a.rest }, 46, theme).map(plain);
  assert.match(rows[2], /auto · ctrl\+a$/);
  assert.ok(!rows.some(row => /\b(work|chat|plan)\b/.test(row)));
  for (const width of [46, 120]) {
    const custom = absorb([["workflow-mode", "workflow: work (alt+w to cycle)"], ["permission-mode", "⏵⏵ auto mode on (ctrl+a to cycle)"]]);
    const rows = mod.renderFooter({ ...fixture(), ...custom, statuses: custom.rest }, width, theme).map(plain);
    assert.match(rows[2], /\bwork\b.*alt\+w/);
    assert.match(rows[3], /auto · ctrl\+a$/);
    const disabled = absorb([["workflow-mode", "workflow: work"], ["permission-mode", "⏵⏵ auto mode on"]]);
    const disabledRows = mod.renderFooter({ ...fixture(), ...disabled, statuses: disabled.rest }, width, theme).map(plain);
    assert.match(disabledRows[2], /\bwork\b · edits and actions$/);
    assert.match(disabledRows[3], /auto$/);
  }
  // Status insertion order cannot let legacy labels override the explicit provider.
  const explicitEntries = [["workflow-mode", "workflow: work (alt+w to cycle)"], ["permission-mode", "⏸ plan mode on (ctrl+w to cycle)"]];
  for (const entries of [explicitEntries, [...explicitEntries].reverse()]) {
    const explicit = absorb(entries);
    assert.deepEqual(explicit.workflow, { kind: "work", key: "alt+w" });
    assert.equal(explicit.mode, undefined);
    for (const width of [46, 120]) {
      const rows = mod.renderFooter({ ...fixture(), ...explicit, statuses: explicit.rest }, width, theme).map(plain);
      assert.ok(rows[2].includes("work"), rows[2]);
      assert.doesNotMatch(rows.join("\n"), new RegExp(`${mod.ICONS.workflow}\\s+plan\\b|${mod.ICONS.gate}`));
      assert.ok(rows.every(row => visibleWidth(row) <= width));
    }
  }
  // Render-state fallback also supports callers that have not absorbed legacy statuses.
  for (const kind of ["chat", "plan"]) {
    const mode = mod.parseModeStatus(`⏸ ${kind} mode on (ctrl+w to cycle)`);
    const rows = mod.renderFooter({ ...fixture(), mode }, 120, theme).map(plain);
    assert.ok(rows[2].includes(kind));
    assert.match(rows[2], /ctrl\+w/);
    assert.ok(!rows.some(row => row.includes(mod.ICONS.gate)));
  }
  assert.deepEqual(mod.parseWorkflowStatus("workflow: chat"), { kind: "chat" });
  assert.equal(mod.parseWorkflowStatus("workflow: unknown"), undefined);
  for (const key of ["workflow-mode", "permission-mode"]) assert.deepEqual(absorb([[key, "unknown status"]]).rest, ["unknown status"]);
});

test("a waiting dialog compacts the footer to one row for herdr-web-ui", () => {
  const s = fixture();
  s.stash = { text: "draft" };
  s.statuses = ["Gate auto", "PLAN mode"];
  assert.ok(mod.renderFooter(s, 120, theme).length > 2);
  s.compact = true;
  for (const width of [30, 46, 120, 200]) {
    const rows = mod.renderFooter(s, width, theme);
    assert.equal(rows.length, 1, `width ${width}`);
  }
  const rows = mod.renderFooter(s, 120, theme).map(plain);
  assert.match(rows[0], /opus-5\.5/);
  assert.match(rows[0], /Context 28%/);
  assert.match(rows[0], /dotfiles|pi-plugins|project/);
});

test("parseMarimoStatus reads the server address", async () => {
  const mod = await import("../src/index.ts");
  assert.equal(mod.parseMarimoStatus("marimo: a.py · :2718 · 1 queued").where, ":2718");
  const remote = mod.parseMarimoStatus("marimo: a.py · nb.example.com/lab · disconnected");
  assert.equal(remote.where, "nb.example.com/lab");
  assert.deepEqual(remote.notes, ["disconnected"]);
});

test("working-stats service: offered while main shows working stats, counting like main", async () => {
  const h = host();
  const ask = () => { const request = { version: 1 }; h.pi.events.emit("pi-plugins.working-stats.v1", request); return request; };
  assert.equal(ask().service, undefined);
  await h.handlers.get("session_start")({}, h.ctx);
  const request = ask();
  assert.equal(request.provider, "pi-status-footer");
  const counter = request.service.create();
  assert.equal(counter.message(1000), undefined);
  counter.apply({ type: "text_delta", contentIndex: 0, delta: "x".repeat(40), partial: { content: [], usage: {} } });
  assert.equal(counter.message(4000), "Working (\u2193 10 tokens \u00b7 4s)");
  counter.reset();
  assert.equal(counter.message(500), undefined);
  await h.handlers.get("session_shutdown")({}, h.ctx);
  assert.equal(ask().service, undefined);
});

test("session-chrome service: another session's footer and gauge in main's surroundings", async () => {
  const h = host();
  const ask = () => { const request = { version: 1 }; h.pi.events.emit("pi-plugins.session-chrome.v1", request); return request; };
  assert.equal(ask().service, undefined);
  await h.handlers.get("session_start")({}, h.ctx);
  const request = ask();
  assert.equal(request.provider, "pi-status-footer");
  h.ctx.modelRegistry.find = (provider, id) => ({ provider, id });
  const session = {
    cwd: h.ctx.cwd, provider: "anthropic", model: "claude-haiku-5", thinking: "low",
    context: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
    totals: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.12, compactions: 0, started: Date.now() - 60_000 },
  };
  const footer = request.service.footer(session, 160, theme).map(plain).join("\n");
  assert.match(footer, /haiku-5/);
  assert.doesNotMatch(footer, /gpt-6-astra/);
  assert.match(footer, /25%/);
  for (const width of [46, 120]) for (const row of request.service.footer(session, width, theme)) assert.ok(visibleWidth(row) <= width);
  // The gauge goes on an editor's borders, and only while the footer is on.
  const editor = { borderColor: (t) => t, renderTopBorder: (w) => "-".repeat(w), renderBottomBorder: (w) => "-".repeat(w) };
  assert.equal(request.service.gauge(editor, () => 50, () => theme), true);
  assert.equal(editor.renderTopBorder(10, 0), "\u2501".repeat(5) + "\u2500".repeat(5));
  await h.handlers.get("session_shutdown")({}, h.ctx);
  assert.equal(ask().service, undefined);
  assert.deepEqual(request.service.footer(session, 160, theme), []);
  assert.equal(editor.renderTopBorder(10, 0), "-".repeat(10));
});

test("pi-recap's automatic session name stays off the footer; a name you set shows", () => {
  assert.equal(mod.ownName("Fixed the parser", "Fixed the parser"), undefined);
  assert.equal(mod.ownName("Parser work", "Fixed the parser"), "Parser work");
  assert.equal(mod.ownName("Parser work", undefined), "Parser work");
  assert.equal(mod.ownName(undefined, undefined), undefined);
});

const quotaRenderFixture = (path, windows, observedAt = now) => {
  const s = fixture();
  s.quotas = path === "quotas" ? [{ source: "Claude acct", updated: observedAt, windows }] : [];
  if (path === "providerUsage") s.providerUsage = [{ provider: "anthropic", source: "Claude account", state: "ready", observedAt, windows }];
  return s;
};

test("Fable visibility uses high usage or the existing near-reset trajectory on both quota paths", () => {
  const hour = 3600_000, day = 24 * hour;
  const cases = [
    [68, 3 * day, false], [10, day, false], [90, day, true], [70, 3 * day, false],
    ...[70.1, 71, 100].flatMap((used) => [3, 7].map((days) => [used, days * day, true])),
    [70, 47 * hour, false], [70, 48 * hour, false], [90, 48 * hour, true],
  ];
  for (const path of ["quotas", "providerUsage"]) for (const [used, left, shown] of cases) {
    const s = quotaRenderFixture(path, [{ label: "Fable", used, reset: now + left }]);
    const text = plain(mod.renderFooter(s, 200, theme).join("\n"));
    assert.equal(text.includes("Fable"), shown, `${path}: ${used}% / ${left / hour}h: ${text}`);
    if (shown && left === 3 * day && (used === 71 || used === 100)) {
      assert.ok(text.includes(`Fable ${used}% used · resets in 3d0h`), text);
    }
  }
  for (const path of ["quotas", "providerUsage"]) {
    const text = mod.renderFooter(quotaRenderFixture(path, [{ label: "fAbLe", used: 71, reset: now + 3 * day }]), 200, theme).join("\n");
    assert.match(text, /fAbLe 71% used · resets in 3d0h/);
  }
});

test("Fable hides unknown and expired windows without losing stale reset-due alerts", () => {
  const cases = [
    [{ label: "Fable", used: 100 }, false],
    [{ label: "Fable", used: 100, reset: now }, true],
    [{ label: "Fable", used: 100, reset: now - 1 }, true],
    [{ label: "Fable", reset: now + 3 * 86400_000 }, false],
    ...[NaN, Infinity, -Infinity].flatMap((value) => [
      [{ label: "Fable", used: 100, reset: value }, value === -Infinity],
      [{ label: "Fable", used: value, reset: now + 3 * 86400_000 }, false],
    ]),
  ];
  for (const path of ["quotas", "providerUsage"]) for (const [window, expired] of cases) {
    const text = plain(mod.renderFooter(quotaRenderFixture(path, [window]), 200, theme).join("\n"));
    assert.doesNotMatch(text, /Fable|resets in/);
    if (expired) assert.match(text, /stale .*· reset due/);
    else assert.doesNotMatch(text, /reset due/);
  }
});

test("high-usage Fable keeps its percentage and row budget at client widths", () => {
  for (const path of ["quotas", "providerUsage"]) for (const used of [71, 100]) {
    const windows = [
      { label: "5h", used: 10, reset: now + 5 * 3600_000 },
      { label: "week", used: 20, reset: now + 7 * 86400_000 },
      { label: "Fable", used, reset: now + 3 * 86400_000 },
    ];
    const s = quotaRenderFixture(path, windows);
    const count = mod.renderFooter(quotaRenderFixture(path, windows.slice(0, 2)), 180, theme).length;
    for (const width of [46, 120, 180]) {
      const rows = mod.renderFooter(s, width, theme).map(plain);
      assert.equal(rows.length, count, `${path} ${used}% width ${width}`);
      assert.ok(rows.every((row) => visibleWidth(row) <= width));
      assert.ok(rows.at(-1).includes(`Fable ${used}%`), rows.at(-1));
      if (width >= 120) assert.ok(rows.at(-1).includes(`Fable ${used}% used · resets in 3d0h`), rows.at(-1));
    }
  }
});

test("ordinary low-usage session and weekly windows retain routine reset countdowns", () => {
  for (const path of ["quotas", "providerUsage"]) {
    const windows = [
      { label: "5h", used: 10, reset: now + 3 * 3600_000 },
      { label: "week", used: 20, reset: now + 7 * 86400_000 },
    ];
    const row = plain(mod.renderFooter(quotaRenderFixture(path, windows), 180, theme).at(-1));
    assert.match(row, /5h 10% used · resets in 3h0m/);
    assert.match(row, /week 20% used · resets in 7d0h/);
  }
});

const controlState = () => Object.fromEntries([
  ["model.open", {}], ["reasoning.cycle", {}],
  ["workflow.cycle", { key: "ctrl+w" }], ["workflow.open", {}],
  ["approvals.open", { key: "ctrl+a" }],
  ["context.open", {}], ["context.skills", {}], ["cache.status", {}], ["mcp.open", {}],
]);
const controlledFixture = () => ({
  ...fixture(), quotas: [], actions: controlState(), primaryKeys: { model: "alt+p", workflow: "ctrl+w", approvals: "ctrl+a" },
  workflow: { kind: "work" }, mode: { kind: "auto", label: "auto" },
  cache: "cold (model)", skills: 7, mcp: { connected: 2, total: 3 }, borderGauge: true,
});
const hitText = (layout, hit) => plain(sliceByColumn(layout.lines[hit.row], hit.startCol, hit.endCol - hit.startCol));

test("a plan model pair shows the model behind it and drops it first when narrow", () => {
  const s = { ...controlledFixture(), model: "opusplan", routedTo: "claude-sonnet-4-5" };
  assert.match(plain(mod.renderFooter(s, 120, theme)[1] ?? ""), /opusplan → sonnet-4\.5/u);
  const narrow = mod.renderFooter(s, 46, theme).map(plain).join("\n");
  assert.match(narrow, /opusplan/u);
  assert.doesNotMatch(narrow, /→ sonnet/u);
  assert.doesNotMatch(mod.renderFooter({ ...s, routedTo: undefined }, 120, theme).map(plain).join("\n"), /→/u);
});

test("a published worker build shows what follows it, consulting, and keeps the model hit target", () => {
  const s = { ...controlledFixture(), model: "claude-opus-5-5", build: { phase: "build", then: "claude-fable-5-2" } };
  const row = (state, width = 120) => plain(mod.renderFooter(state, width, theme)[1] ?? "");
  assert.match(row(s), /opus-5\.5 building · then fable-5\.2/u);
  assert.match(row({ ...s, model: "claude-fable-5-2", build: { phase: "consult", then: "claude-opus-5-5" } }), /fable-5\.2 consulting · then opus-5\.5/u);
  assert.doesNotMatch(row({ ...s, build: undefined }), /building|then/u);
  const narrow = mod.renderFooter(s, 46, theme).map(plain).join("\n");
  assert.match(narrow, /opus-5\.5/u);
  assert.doesNotMatch(narrow, /then fable/u);
  const layout = mod.layoutFooter(s, 180, theme);
  const hit = layout.hits.find((candidate) => hitText(layout, candidate).includes("opus-5.5"));
  assert.equal(hit?.action, "model.open");
});

test("final cell metadata selects only explicit values, never labels, icons, separators or inline-hint gaps", () => {
  const s = controlledFixture();
  s.model = "日本語-e\u0301-model";
  const layout = mod.layoutFooter(s, 180, getThemeByName("dark"));
  assert.deepEqual(mod.renderFooter(s, 180, getThemeByName("dark")), layout.lines);
  assert.deepEqual(layout.hits.map((hit) => [hit.action, hitText(layout, hit)]), [
    ["model.open", "日本語-e\u0301-model"], ["reasoning.cycle", "xhigh"], ["model.open", "alt+p"],
    ["workflow.cycle", "work"], ["workflow.cycle", "ctrl+w"], ["approvals.open", "auto"], ["approvals.open", "ctrl+a"],
    ["context.open", "28%"], ["cache.status", "Cache cold"], ["mcp.open", "MCP 2/3"], ["context.skills", "Skills 7"],
  ]);
  for (const hit of layout.hits) {
    assert.equal(hit.endCol - hit.startCol, visibleWidth(hitText(layout, hit)));
    assert.ok(!/^\s|\s$/.test(hitText(layout, hit)), hitText(layout, hit));
    assert.ok(!hitText(layout, hit).includes(" · "));
  }
  const hints = layout.hits.filter((hit) => ["alt+p", "ctrl+w", "ctrl+a"].includes(hitText(layout, hit)));
  assert.ok(new Set(hints.map((hit) => hit.endCol)).size > 1, "hints follow their row content rather than sharing a right rail");
  for (const hit of hints) {
    assert.equal(plain(sliceByColumn(layout.lines[hit.row], hit.startCol - 3, 3)), " · ");
    assert.match(plain(layout.lines[hit.row]), / · (?:alt\+p|ctrl\+w|ctrl\+a)$/u);
  }
});

test("control-row hint reservation has the exact 18-cell threshold and never sacrifices state to a dangling key", () => {
  const s = controlledFixture();
  s.model = "sol"; s.thinking = undefined; s.actions = { "model.open": {} };
  for (const width of [27, 28, 29, 59, 60, 120, 180]) {
    const layout = mod.layoutFooter(s, width, theme);
    const hinted = width >= 29;
    assert.equal(layout.lines[1].endsWith("alt+p"), hinted, `width ${width}`);
    assert.ok(layout.lines[1].includes("sol"));
    assert.equal(layout.hits.filter((hit) => hit.row === 1).length, hinted ? 2 : 1);
    if (hinted) assert.match(plain(layout.lines[1]), /sol · alt\+p$/u);
  }
  for (let width = 1; width <= 240; width++) {
    const rows = mod.layoutFooter(s, width, theme);
    assert.ok(rows.lines.every((line) => visibleWidth(line) <= width), `overflow at ${width}`);
  }
  const tiny = mod.layoutFooter({ ...s, model: "日本語" }, 5, theme);
  assert.equal(tiny.hits.filter((hit) => hit.row === 1).length, 0, "a clipped model/ellipsis is inert");
  const narrow = mod.layoutFooter(controlledFixture(), 28, theme);
  assert.ok(!narrow.hits.some((hit) => hit.action === "reasoning.cycle"), "dropped reasoning has no invisible controls");
});

test("model, workflow, reasoning and approvals keep separate rows for every workflow", () => {
  for (const workflow of ["work", "chat", "plan"]) {
    const s = { ...controlledFixture(), workflow: { kind: workflow } };
    for (const width of [46, 120, 180]) {
      const layout = mod.layoutFooter(s, width, theme);
      assert.equal(layout.lines.length, 5);
      assert.ok(layout.lines[1].includes(mod.ICONS.model));
      assert.ok(!layout.lines[1].includes(workflow));
      assert.ok(layout.lines[2].includes(workflow));
      assert.match(layout.lines[3], /auto/);
      assert.equal(layout.lines.filter((line) => line.includes(workflow)).length, 1);
      assert.equal(layout.lines[2].endsWith("ctrl+w"), true);
      assert.equal(layout.lines[1].endsWith("alt+p"), true);
      assert.equal(layout.hits.find((hit) => hitText(layout, hit) === workflow).action, "workflow.cycle");
      if (width >= 120) assert.match(layout.lines[1], /opus-5\.5 · .*reasoning xhigh/);
      const compact = mod.layoutFooter({ ...s, compact: true, stash: { text: "draft" }, bg: [{ kind: "job", name: "tests", elapsed: "2:14" }] }, width, theme);
      assert.equal(compact.lines.length, 1);
      assert.deepEqual(compact.hits, []);
      assert.doesNotMatch(compact.lines[0], /alt\+p|ctrl\+w|ctrl\+a/);
      assert.ok(compact.lines[0].includes(workflow));
    }
  }
  const layout = mod.layoutFooter(controlledFixture(), 180, theme);
  assert.match(layout.lines[1], /reasoning xhigh/);
  assert.ok(!layout.hits.some((hit) => hit.action === "effort.toggle"));
});

test("context owns cold/unknown/timed cache, telemetry actions and no speculative controls", () => {
  for (const [cache, expected] of [["cold", "cold"], ["cold (model)", "cold"], ["cold?", "unknown"], ["4:12", "4:12"], [undefined, "unknown"]]) {
    const s = { ...controlledFixture(), cache };
    const layout = mod.layoutFooter(s, 180, theme);
    assert.ok(layout.lines[4].includes(`Cache ${expected}`));
    assert.doesNotMatch(layout.lines[1], /Cache|4:12/);
    assert.equal(hitText(layout, layout.hits.find((hit) => hit.action === "cache.status")), `Cache ${expected}`);
    assert.equal(layout.lines[4].includes("model changed"), cache === "cold (model)");
    assert.ok(!layout.hits.some((hit) => /compact|warm|yolo/.test(hit.action)));
    const bare = mod.layoutFooter({ ...s, actions: undefined, primaryKeys: undefined }, 180, theme);
    assert.deepEqual(bare.hits, []);
    if (!cache) assert.doesNotMatch(bare.lines[4], /Cache/);
  }
  const unknown = mod.layoutFooter({ ...controlledFixture(), context: { percent: null, tokens: null, contextWindow: 200000 } }, 180, theme);
  assert.equal(hitText(unknown, unknown.hits.find((hit) => hit.action === "context.open")), "unknown");
  assert.doesNotMatch(unknown.lines[4], /0%/);
});

test("Final layouts and hit bounds fit all widths 1..240 in both ANSI themes", () => {
  for (const name of ["light", "dark"]) for (const kind of ["work", "chat", "plan"]) {
    const paint = getThemeByName(name);
    const s = { ...controlledFixture(), model: "日本語-e\u0301-physical-model", workflow: { kind } };
    for (let width = 1; width <= 240; width++) {
      const layout = mod.layoutFooter(s, width, paint);
      assert.equal(layout.lines.length, 5);
      assert.ok(layout.lines.every((line) => visibleWidth(line) <= width && !/[\r\n\t]/.test(plain(line))), `${name} ${kind} ${width}`);
      for (const hit of layout.hits) {
        assert.ok(hit.startCol >= 0 && hit.endCol > hit.startCol && hit.endCol <= visibleWidth(layout.lines[hit.row]));
        assert.ok(hitText(layout, hit).length > 0);
        assert.ok(!hitText(layout, hit).includes("…"), "partial labels are inert");
        assert.ok(!layout.hits.some((other) => other !== hit && other.row === hit.row && other.startCol < hit.endCol && other.endCol > hit.startCol), "hits never overlap");
      }
    }
  }
});

test("snapshot and action discovery run outside render, coalesce, and retire old-frame callbacks on shutdown", async () => {
  const h = host();
  h.ctx.model = { provider: "test", id: "test", contextWindow: 1000 };
  let rendering = false, queries = 0;
  const assertOutside = () => { assert.equal(rendering, false); queries++; };
  h.pi.events.on("pi-plugins.footer-actions.v1", (request) => { assertOutside(); request.actions["cache.status"] = { label: "Cache", run() {} }; });
  const getCommands = h.pi.getCommands;
  h.pi.getCommands = () => { assertOutside(); return getCommands(); };
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    const before = queries;
    rendering = true;
    try { for (let i = 0; i < 10; i++) h.footer.render(120); }
    finally { rendering = false; }
    assert.equal(queries, before);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(queries, before + 2, "one deferred actions/commands snapshot for the entire burst");
    const old = h.footer;
    old.render(120);
    await h.handlers.get("session_shutdown")({}, h.ctx);
    const stopped = queries;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(queries, stopped);
    assert.deepEqual(old.render(120), []);
  } finally { await h.handlers.get("session_shutdown")({}, h.ctx); }
});

test("provider usage layout preserves unknown windows and reset-due stale readings", () => {
  const reading = { provider: "google", source: "Google Antigravity subscription", state: "ready", observedAt: now,
    windows: [{ label: "5h", used: 30, reset: now + 3600_000 }, { label: "weekly", reset: now - 1 }] };
  for (const width of [46, 120, 180]) {
    const rows = mod.renderFooter({ ...fixture(), quotas: [], providerUsage: [reading] }, width, theme).map(plain);
    assert.ok(rows.every((row) => visibleWidth(row) <= width));
    const quota = rows.at(-1);
    assert.match(quota, /Antigravity/);
    assert.match(quota, /reset due/);
    if (width >= 120) assert.match(quota, /stale/);
    if (width >= 120) {
      assert.match(quota, /5h 30% used/);
      assert.match(quota, /weekly unknown/);
      assert.doesNotMatch(quota, /weekly 0%/);
    }
  }
});

const overageRows = (usage, width) => mod.renderFooter({ ...fixture(), quotas: [], providerUsage: [usage] }, width, theme).map(plain);
const claudeReading = (used, extra) => ({ provider: "anthropic", source: "Claude subscription", state: "ready", observedAt: now,
  windows: [{ label: "week", used, reset: now + 3 * 86400_000 }], extra });
const codexReading = (used, access) => ({ provider: "openai-codex", source: "Codex account", state: "ready", observedAt: now,
  windows: [{ label: "week", used, reset: now + 3 * 86400_000 }], access });

test("Claude extra usage shows what is used, what is left and whether it is billing now", () => {
  const spend = { enabled: true, used: 76.73, limit: 100, currency: "USD", capReached: false };
  const uncapped = { enabled: true, used: 441.5, uncapped: true, currency: "USD", capReached: false };
  for (const width of [46, 120, 180]) {
    for (const reading of [claudeReading(100, spend), claudeReading(100, uncapped), claudeReading(100, { ...spend, capReached: true }), claudeReading(100, { enabled: false }), claudeReading(95, spend)]) {
      assert.ok(overageRows(reading, width).every((row) => visibleWidth(row) <= width));
    }
  }
  const wide = overageRows(claudeReading(100, spend), 180).at(-1);
  assert.match(wide, /week 100% used.* · billing extra usage · \$76\.73 used · \$23\.27 left/);
  assert.doesNotMatch(wide, /extra usage on/);
  assert.match(overageRows(claudeReading(100, uncapped), 180).at(-1), /billing extra usage · \$441\.50 used · no cap/);
  assert.match(overageRows(claudeReading(100, spend), 46).at(-1), /on extra \$76\.73/);
  assert.match(overageRows(claudeReading(100, { ...spend, capReached: true }), 180).at(-1), /extra usage cap reached · \$76\.73 used/);
  assert.match(overageRows(claudeReading(100, { enabled: false }), 180).at(-1), /limit reached · extra usage off/);
  const unknown = overageRows(claudeReading(100, undefined), 180).at(-1);
  assert.match(unknown, /week 100% used/);
  assert.doesNotMatch(unknown, /limit reached|extra usage/);
  const under = overageRows(claudeReading(95, spend), 180).at(-1);
  assert.match(under, /extra usage on · \$76\.73 used · \$23\.27 left/);
  assert.doesNotMatch(under, /billing|cap reached/);
  assert.match(overageRows(claudeReading(95, uncapped), 180).at(-1), /extra usage on · \$441\.50 used · no cap/);
  // A cap that is not reported is unknown, not unlimited.
  assert.doesNotMatch(overageRows(claudeReading(95, { enabled: true, used: 5, currency: "USD" }), 180).at(-1), /no cap|left/);
});

test("Codex at its limit shows whether it still serves and its credits", () => {
  for (const width of [46, 120, 180]) {
    for (const reading of [codexReading(100, { allowed: true, limitReached: false }), codexReading(100, { limitReached: true }), codexReading(50, { allowed: true }),
      codexReading(100, { allowed: true, credits: { balance: 1250, unlimited: false } })]) {
      assert.ok(overageRows(reading, width).every((row) => visibleWidth(row) <= width));
    }
  }
  assert.match(overageRows(codexReading(100, { allowed: true, limitReached: false }), 180).at(-1), /still allowed/);
  const blocked = overageRows(codexReading(100, { allowed: false, limitReached: true, credits: { balance: 0, unlimited: false } }), 180).at(-1);
  assert.match(blocked, /limit reached · no credits/);
  assert.doesNotMatch(blocked, /still allowed/);
  assert.match(overageRows(codexReading(100, { allowed: true, credits: { balance: 1250, unlimited: false } }), 180).at(-1), /on credits · 1,250 credits left/);
  assert.match(overageRows(codexReading(50, { allowed: true, credits: { balance: 12.5, unlimited: false } }), 180).at(-1), /12\.5 credits left/);
  const idle = overageRows(codexReading(50, { allowed: true, credits: { balance: 0, unlimited: false } }), 180).at(-1);
  assert.doesNotMatch(idle, /still allowed|limit reached|credits/);
});

test("Antigravity shows its Google One AI credit balance without claiming it is in use", () => {
  const reading = (used, balance) => ({ provider: "google", source: "Google Antigravity subscription", state: "ready", observedAt: now,
    windows: [{ label: "Gemini 5h", used, reset: now + 3600_000, pool: "Gemini", scope: "shared", quotaId: "gemini-5h" }], access: { credits: { balance, unlimited: false } } });
  for (const width of [46, 120, 180]) assert.ok(overageRows(reading(100, 1200), width).every((row) => visibleWidth(row) <= width));
  const full = overageRows(reading(100, 1200), 180).at(-1);
  assert.match(full, /1,200 AI credits left/);
  assert.doesNotMatch(full, /limit reached|billing|on credits/);
  assert.match(overageRows(reading(100, 0), 180).at(-1), /no AI credits/);
  assert.match(overageRows(reading(40, 1200), 180).at(-1), /1,200 AI credits left/);
  assert.doesNotMatch(overageRows(reading(40, 0), 180).at(-1), /credits/);
});

test("provider snapshots select Google pools, child sources and invalidate changed identities without render I/O", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  let token = "ya29.firstToken", oauth = true, rendering = false;
  const reset = new Date(Date.now() + 3600_000).toISOString();
  globalThis.fetch = async (url, init) => {
    assert.equal(rendering, false, "render must not start quota requests");
    calls.push({ url, authorization: init.headers.Authorization });
    const body = url.endsWith("loadCodeAssist") ? { cloudaicompanionProject: "project" } : { groups: [{ buckets: [
      { bucketId: "gemini-5h", remainingFraction: 0.7, resetTime: reset },
      { bucketId: "gemini-weekly", resetTime: reset },
      { bucketId: "3p-5h", remainingFraction: init.headers.Authorization === "Bearer ya29.secondToken" ? 0.4 : 0.2, resetTime: reset },
    ] }] };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const h = host();
  const gemini = { provider: "google", id: "antigravity-gemini-pro", contextWindow: 1000 };
  const claude = { ...gemini, id: "antigravity-claude-sonnet" };
  h.ctx.model = gemini;
  h.ctx.modelRegistry.find = () => h.ctx.model;
  h.ctx.modelRegistry.isUsingOAuth = () => oauth;
  h.ctx.modelRegistry.getApiKeyForProvider = async () => { assert.equal(rendering, false); return token; };
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /Antigravity\s+Gemini 5h 30% used.*Gemini weekly unknown/));
    const chrome = { version: 1 };
    h.pi.events.emit("pi-plugins.session-chrome.v1", chrome);
    const child = { cwd: h.ctx.cwd, provider: "google", model: claude.id,
      context: { tokens: 10, contextWindow: 1000, percent: 1 }, totals: fixture().totals };
    const before = calls.length;
    rendering = true;
    try {
      for (let i = 0; i < 5; i++) {
        assert.match(plain(h.footer.render(180).join("\n")), /Gemini 5h 30% used/);
        const lines = chrome.service.footer(child, 180, theme).map(plain).join("\n");
        assert.match(lines, /Antigravity\s+5h 80% used/);
        assert.doesNotMatch(lines, /30% used|weekly unknown/);
      }
    } finally { rendering = false; }
    assert.equal(calls.length, before);
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /Gemini 5h \[shared\] 30% used/);
    assert.match(h.notices.at(-1), /third-party 5h \[shared\] 80% used/);
    assert.doesNotMatch(h.notices.at(-1), /ya29\.firstToken/);

    oauth = false;
    await h.handlers.get("model_select")({}, h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /Antigravity · limits unavailable/));
    assert.doesNotMatch(plain(h.footer.render(180).join("\n")), /30% used|80% used/);
    await vi.waitFor(async () => {
      await h.commands.get("status").handler("details", h.ctx);
      assert.match(h.notices.at(-1), /Vault custody/);
    });
    assert.doesNotMatch(h.notices.at(-1), /ya29\.firstToken|30% used/);

    oauth = true; token = "ya29.secondToken"; h.ctx.model = claude;
    await h.handlers.get("model_select")({}, h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /Antigravity\s+5h 60% used/));
    assert.ok(calls.some((call) => call.authorization === "Bearer ya29.secondToken"));
    assert.doesNotMatch(plain(h.footer.render(180).join("\n")), /30% used|80% used|weekly unknown/);
    await h.commands.get("status").handler("details", h.ctx);
    assert.doesNotMatch(h.notices.at(-1), /ya29\.(firstToken|secondToken)/);
  } finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    globalThis.fetch = realFetch;
  }
});

test("Google model fallback never borrows another model's quota in child chrome or during a model switch", async () => {
  const realFetch = globalThis.fetch;
  let releaseSecond;
  const secondModels = new Promise((resolve) => { releaseSecond = resolve; });
  let modelRequests = 0;
  globalThis.fetch = async (url) => {
    if (url.endsWith("loadCodeAssist")) return new Response(JSON.stringify({ cloudaicompanionProject: "synthetic-project" }));
    if (url.endsWith("retrieveUserQuotaSummary")) return new Response("{}", { status: 404 });
    if (url.endsWith("fetchAvailableModels")) {
      modelRequests++;
      if (modelRequests === 1) return new Response(JSON.stringify({ models: { "gemini-pro": { quotaInfo: { remainingFraction: 0.5 } } } }));
      return secondModels;
    }
    throw new Error("unexpected external request");
  };
  const h = host();
  const gemini = { provider: "google", id: "antigravity-gemini-pro", contextWindow: 1000 };
  const flash = { ...gemini, id: "antigravity-gemini-flash" };
  h.ctx.model = gemini;
  h.ctx.modelRegistry.find = () => h.ctx.model;
  h.ctx.modelRegistry.isUsingOAuth = () => true;
  h.ctx.modelRegistry.getApiKeyForProvider = async () => "ya29.syntheticToken";
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /Antigravity\s+model 50% used/));
    const chrome = { version: 1 };
    h.pi.events.emit("pi-plugins.session-chrome.v1", chrome);
    const child = { cwd: h.ctx.cwd, provider: "google", model: flash.id,
      context: { tokens: 10, contextWindow: 1000, percent: 1 }, totals: fixture().totals };
    assert.match(plain(chrome.service.footer(child, 180, theme).join("\n")), /Antigravity · limits unavailable/);
    assert.doesNotMatch(plain(chrome.service.footer(child, 180, theme).join("\n")), /50% used/);
    h.ctx.model = flash;
    await h.handlers.get("model_select")({}, h.ctx);
    await vi.waitFor(() => assert.equal(modelRequests, 2));
    assert.match(plain(h.footer.render(180).join("\n")), /Antigravity · limits unavailable/);
    assert.doesNotMatch(plain(h.footer.render(180).join("\n")), /50% used/);
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /google \(Google Antigravity subscription\): limits unavailable: Google quota has not been observed for the selected model/);
    assert.doesNotMatch(h.notices.at(-1), /50% used/);
    releaseSecond(new Response(JSON.stringify({ models: { "gemini-flash": { quotaInfo: { remainingFraction: 0.25 } } } })));
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /Antigravity\s+model 75% used/));
    assert.match(plain(chrome.service.footer({ ...child, model: gemini.id }, 180, theme).join("\n")), /Antigravity · limits unavailable/);
    assert.match(plain(chrome.service.footer(child, 180, theme).join("\n")), /Antigravity\s+model 75% used/);
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /Gemini model \[model\] 75% used/);
  } finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    globalThis.fetch = realFetch;
  }
});

test("provider snapshots distinguish local and remote sources and bound all-mode rows", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("unexpected network request"); };
  const h = host();
  const configured = [
    { provider: "openai", id: "gpt", contextWindow: 1000 },
    { provider: "alpha", id: "remote", baseUrl: "https://api.example.invalid" },
    { provider: "beta", id: "remote" },
    { provider: "local", id: "local", baseUrl: "http://localhost:1234" },
  ];
  h.ctx.model = configured[0];
  h.ctx.modelRegistry.getAvailable = () => configured;
  h.ctx.modelRegistry.getProvider = (id) => ({ getModels: () => configured.filter((model) => model.provider === id) });
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /Codex · limits unavailable/));
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /openai-codex \(Codex account\): limits unavailable/);
    assert.doesNotMatch(h.notices.at(-1), /openai \(OpenAI subscription\)/);
    await h.commands.get("status").handler("all", h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /alpha · limits unavailable · \+1 more/));
    for (const width of [46, 120, 180]) {
      const lines = h.footer.render(width).map(plain);
      assert.equal(lines.filter((line) => /limits unavailable|no account quota/.test(line)).length, 2);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
    }
    await h.commands.get("status").handler("details", h.ctx);
    for (const id of ["openai-codex", "alpha", "beta", "local"]) assert.match(h.notices.at(-1), new RegExp(`${id} \\(`));
    assert.match(h.notices.at(-1), /alpha \(alpha\): limits unavailable: Subscription allowance is not exposed for API key authentication/);
    assert.match(h.notices.at(-1), /local \(Local inference\): no account quota/);
    await h.commands.get("status").handler("on", h.ctx);
    h.ctx.model = configured[3];
    await h.handlers.get("model_select")({}, h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /Local · no account quota/));
    assert.doesNotMatch(plain(h.footer.render(180).join("\n")), /OpenAI|limits unavailable/);
  } finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    globalThis.fetch = realFetch;
  }
});

test("Google AI Ultra reads its pooled monthly allowance from generativelanguage.googleapis.com without borrowing Antigravity", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  const resetIso = new Date(Date.now() + 10 * 86_400_000).toISOString();
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ remainingPercentage: 89.4, resetTime: resetIso }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const h = host();
  const ultra = { provider: "google-ai-ultra", id: "gemini-4-neon", baseUrl: "https://generativelanguage.googleapis.com/v1beta", contextWindow: 1048576 };
  h.ctx.model = ultra;
  h.ctx.modelRegistry.getAvailable = () => [ultra];
  h.ctx.modelRegistry.getProvider = (id) => ({ getModels: () => id === "google-ai-ultra" ? [ultra] : [] });
  h.ctx.modelRegistry.find = (provider, id) => provider === "google-ai-ultra" && id === ultra.id ? ultra : undefined;
  h.ctx.modelRegistry.isUsingOAuth = (model) => model?.provider === "google-ai-ultra";
  // Real Pi 1.9 returns headers.Authorization from getProviderAuth and undefined from getApiKeyForProvider.
  h.ctx.modelRegistry.getProviderAuth = async (id) => id === "google-ai-ultra" ? { auth: { headers: { Authorization: "Bearer ya29.synthetic.ultra-token" } } } : undefined;
  h.ctx.modelRegistry.getApiKeyForProvider = async () => undefined;
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(plain(h.footer.render(180).join("\n")), /Google AI Ultra month 10\.6% used/));
    for (const width of [46, 120, 180]) {
      const lines = h.footer.render(width).map(plain);
      assert.ok(lines.some((line) => /Google AI Ultra/.test(line)), `expected Google AI Ultra row at width ${width}`);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
    }
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /google-ai-ultra \(Google AI Ultra plan\): month \[shared\] 10\.6% used; reset .*https:\/\/ai\.dev\/connect/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota");
    assert.equal(calls[0].init.headers.Authorization, "Bearer ya29.synthetic.ultra-token");
    // Per-minute 429 (< 300s Retry-After) keeps the live reading; monthly 429 (>= 300s) surfaces exhaustion and reset.
    h.handlers.get("after_provider_response")({ status: 429, headers: { "Retry-After": "30" } }, h.ctx);
    assert.match(plain(h.footer.render(180).join("\n")), /Google AI Ultra month 10\.6% used/);
    h.handlers.get("after_provider_response")({ status: 429, headers: { "Retry-After": "7200" } }, h.ctx);
    assert.match(plain(h.footer.render(180).join("\n")), /Google AI Ultra month 100% used · resets in 2h0m/);
    // A subsequent 2xx clears the observed 429 exhaustion back to the cached live reading.
    h.handlers.get("after_provider_response")({ status: 200, headers: {} }, h.ctx);
    assert.match(plain(h.footer.render(180).join("\n")), /Google AI Ultra month 10\.6% used/);
  } finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    globalThis.fetch = realFetch;
  }
});

// Modern inference stays separate from the legacy account-only source. Every
// fixture has its own cache home and synthetic registry/transport; no host login.
async function withOpenAIAccount(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-openai-"));
  const oldCache = process.env.XDG_CACHE_HOME;
  const realFetch = globalThis.fetch;
  process.env.XDG_CACHE_HOME = dir;
  const h = host([], dir), resolutions = [], fetches = [];
  const state = { account: "account-A", token: undefined, rejected: false };
  const model = { provider: "openai", id: "gpt-modern", contextWindow: 200000, reasoning: true };
  h.ctx.model = model;
  h.ctx.modelRegistry.getAvailable = () => [model]; // Zero legacy inference models.
  h.ctx.modelRegistry.getProvider = (id) => ({ getModels: () => id === "openai" ? [model] : [] });
  h.ctx.modelRegistry.getApiKeyForProvider = async (provider) => {
    resolutions.push(provider);
    assert.equal(provider, "openai-codex", "quota resolution may ask only for the separate legacy login");
    if (state.rejected) throw new Error("synthetic registry rejection");
    return state.token ?? (state.account ? jwt({ "https://api.openai.com/auth": { chatgpt_account_id: state.account } }) : undefined);
  };
  h.pi.setModel = () => { assert.fail("account refresh must not select an inference model"); };
  h.pi.sendUserMessage = () => { assert.fail("account refresh must not prompt inference"); };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    const account = init.headers["chatgpt-account-id"];
    assert.equal(init.headers.Authorization, `Bearer ${jwt({ "https://api.openai.com/auth": { chatgpt_account_id: account } })}`);
    fetches.push({ url, init, account });
    const body = codexUsage(account === "account-B" ? 67 : 25, Date.now());
    body.additional_rate_limits[0].limit_name = account === "account-B" ? "B-reserve" : "A-reserve";
    return new Response(JSON.stringify(body));
  };
  try { await run({ h, state, resolutions, fetches, model }); }
  finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    await settle();
    globalThis.fetch = realFetch;
    if (oldCache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = oldCache;
    await rm(dir, { recursive: true, force: true });
  }
}

test("modern OpenAI uses one cached Codex account row with zero legacy models and no child render I/O", async () => {
  await withOpenAIAccount(async ({ h, resolutions, fetches, model }) => {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /Codex\s+week 25% used.*A-reserve/));
    await h.commands.get("status").handler("on", h.ctx);
    await settle();
    assert.equal(fetches.length, 1);
    assert.deepEqual([...new Set(resolutions)], ["openai-codex"]);
    assert.equal(h.ctx.model, model);
    assert.match(footerText(h), /gpt-modern/);
    assert.equal(h.ctx.model.provider, "openai");
    assert.equal(h.footer.render(180).filter((line) => /Codex/.test(plain(line))).length, 1);
    assert.doesNotMatch(footerText(h), /OpenAI · limits unavailable|diagnostic|unverified|warning/i);
    const chrome = { version: 1 };
    h.pi.events.emit("pi-plugins.session-chrome.v1", chrome);
    const child = { cwd: h.ctx.cwd, provider: "openai", model: "gpt-child", thinking: "low",
      context: { tokens: 10, contextWindow: 1000, percent: 1 }, totals: fixture().totals };
    const before = { resolutions: resolutions.length, fetches: fetches.length };
    h.ctx.modelRegistry.getAvailable = () => { assert.fail("child render must not discover providers"); };
    h.ctx.modelRegistry.getApiKeyForProvider = () => { assert.fail("render must not resolve auth"); };
    for (const width of [46, 120, 180]) {
      for (let i = 0; i < 3; i++) {
        const rows = chrome.service.footer(child, width, theme).map(plain);
        assert.equal(rows.filter((line) => /Codex/.test(line)).length, 1);
        assert.match(rows.join("\n"), /25% used/);
        assert.doesNotMatch(rows.join("\n"), /ctrl\+|alt\+|warning|diagnostic/i);
        assert.ok(rows.every((line) => visibleWidth(line) <= width));
        h.footer.render(width);
      }
    }
    assert.deepEqual({ resolutions: resolutions.length, fetches: fetches.length }, before);
    assert.deepEqual(h.notices, ["Custom footer enabled"], "only the ordinary /status on confirmation, no account-mapping notice");
  });
});

for (const auth of ["missing", "rejected", "malformed", "no-account-claim"]) {
  test(`modern OpenAI with ${auth} legacy auth is unavailable without a fallback`, async () => {
    await withOpenAIAccount(async ({ h, state, resolutions, fetches }) => {
      if (auth === "missing") state.account = undefined;
      if (auth === "rejected") state.rejected = true;
      if (auth === "malformed") state.token = "synthetic-not-a-jwt";
      if (auth === "no-account-claim") state.token = jwt({ sub: "synthetic-user" });
      await h.handlers.get("session_start")({}, h.ctx);
      await vi.waitFor(async () => {
        await h.commands.get("status").handler("details", h.ctx);
        assert.match(h.notices.at(-1), /openai-codex \(Codex account\): limits unavailable: (?:Pi's subscription OAuth credential is unavailable|Account quota is unavailable)/);
      });
      assert.deepEqual([...new Set(resolutions)], ["openai-codex"]);
      assert.equal(fetches.length, 0);
      for (const width of [46, 120, 180]) {
        const text = footerText(h, width);
        assert.equal(text.split("\n").filter((line) => /Codex/.test(line)).length, 1);
        assert.match(text, /Codex · limits unavailable/);
        assert.doesNotMatch(text, /OpenAI · limits unavailable|0% used|diagnostic|unverified/i);
      }
    });
  });
}

test("all-mode and details deduplicate OpenAI/Codex aliases, keep two rows and count remaining sources", async () => {
  await withOpenAIAccount(async ({ h, model }) => {
    const configured = [model, { provider: "openai-codex", id: "legacy-model" },
      { provider: "alpha", id: "remote" }, { provider: "beta", id: "remote" }, { provider: "gamma", id: "remote" }];
    h.ctx.modelRegistry.getAvailable = () => configured;
    h.ctx.modelRegistry.getProvider = (id) => ({ getModels: () => configured.filter((entry) => entry.provider === id) });
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /week 25% used/));
    await h.commands.get("status").handler("all", h.ctx);
    await settle();
    for (const width of [46, 120, 180]) {
      const rows = h.footer.render(width).map(plain);
      assert.equal(rows.filter((line) => /Codex|limits unavailable/.test(line)).length, 2);
      assert.equal(rows.filter((line) => /Codex/.test(line)).length, 1);
      assert.match(rows.join("\n"), /alpha · limits unavailable · \+2 more/);
      assert.doesNotMatch(rows.join("\n"), /OpenAI · limits unavailable/);
    }
    const before = h.notices.length;
    await h.commands.get("status").handler("details", h.ctx);
    assert.equal(h.notices.length, before + 1, "details is the only notice");
    const details = h.notices.at(-1);
    assert.match(details, /Model: openai\/gpt-modern/);
    assert.equal(details.split("\n").filter((line) => line.startsWith("openai-codex (")).length, 1);
    assert.match(details, /openai-codex \(Codex account\): week 25% used/);
    for (const id of ["alpha", "beta", "gamma"]) assert.match(details, new RegExp(`^${id} \\(`, "m"));
    assert.doesNotMatch(details, /^openai \(|Diagnostic Codex|applicability to modern OpenAI|Codex quota only/im);
    const accountLine = details.split("\n").find((line) => line.startsWith("openai-codex ("));
    assert.doesNotMatch(accountLine, /diagnostic|unverified|disclaimer/i);
  });
});

test("Codex refresh rechecks unchanged identity, clears auth loss and never lends A's pools to B", async () => {
  await withOpenAIAccount(async ({ h, state, resolutions, fetches }) => {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /25% used.*A-reserve/));
    const previousResolutions = resolutions.length;
    await h.handlers.get("model_select")({}, h.ctx);
    await vi.waitFor(() => assert.ok(resolutions.length >= previousResolutions + 2));
    assert.equal(fetches.length, 1, "unchanged identity uses the shared five-minute cache");
    state.account = undefined;
    await h.handlers.get("model_select")({}, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /Codex · limits unavailable/));
    assert.doesNotMatch(footerText(h), /25% used|A-reserve/);
    state.account = "account-B";
    await h.handlers.get("model_select")({}, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /67% used.*B-reserve/));
    assert.doesNotMatch(footerText(h), /25% used|A-reserve/);
    assert.deepEqual(fetches.map((call) => call.account), ["account-A", "account-B"]);
    await h.commands.get("status").handler("details", h.ctx);
    assert.doesNotMatch(h.notices.at(-1), /25% used|A-reserve/);
  });
});

for (const transition of ["account-change", "reload"]) {
  test(`a late Codex transport ignoring abort cannot publish across ${transition}`, async () => {
    await withOpenAIAccount(async ({ h, state, fetches }) => {
      const transport = globalThis.fetch;
      let release;
      globalThis.fetch = async (url, init) => {
        if (init.headers["chatgpt-account-id"] !== "account-A") return transport(url, init);
        fetches.push({ account: "account-A", init });
        return new Promise((resolve) => { release = resolve; }); // Deliberately ignores signal.
      };
      await h.handlers.get("session_start")({}, h.ctx);
      await vi.waitFor(() => assert.equal(typeof release, "function"));
      const oldFooter = h.footer;
      state.account = "account-B";
      if (transition === "reload") {
        await h.handlers.get("session_shutdown")({}, h.ctx);
        await h.handlers.get("session_start")({}, h.ctx);
        await vi.waitFor(() => assert.match(footerText(h), /67% used.*B-reserve/));
        assert.equal(fetches[0].init.signal.aborted, true);
        assert.deepEqual(oldFooter.render(180), []);
      } else {
        await h.handlers.get("model_select")({}, h.ctx);
      }
      release(quotaResponse(91));
      if (transition === "account-change") {
        await vi.waitFor(async () => {
          await h.commands.get("status").handler("details", h.ctx);
          assert.match(h.notices.at(-1), /subscription account changed during the quota read/);
        });
        assert.match(footerText(h), /Codex · limits unavailable/);
        await h.handlers.get("model_select")({}, h.ctx);
      }
      await vi.waitFor(() => assert.match(footerText(h), /67% used.*B-reserve/));
      await settle();
      assert.doesNotMatch(footerText(h), /91% used|A-reserve/);
    });
  });
}

test("modern OpenAI headers and stream events never update or refresh the legacy Codex observation", async () => {
  await withOpenAIAccount(async ({ h, resolutions, fetches }) => {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /25% used.*A-reserve/));
    const before = resolutions.length;
    await h.handlers.get("after_provider_response")({ headers: {
      "x-codex-primary-used-percent": "93", "x-codex-primary-window-minutes": "10080" } }, h.ctx);
    await h.handlers.get("provider_stream_event")({ provider: "openai", data: { type: "codex.rate_limits",
      rate_limits: { primary: { used_percent: 94, window_minutes: 10080 } } } }, h.ctx);
    await settle();
    assert.equal(resolutions.length, before);
    assert.equal(fetches.length, 1);
    assert.match(footerText(h), /25% used.*A-reserve/);
    assert.doesNotMatch(footerText(h), /93%|94%/);
  });
});

test("legacy Codex headers and events revalidate identity instead of assigning passive data to another account", async () => {
  await withOpenAIAccount(async ({ h, state, resolutions, fetches }) => {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /25% used.*A-reserve/));
    h.ctx.model = { ...h.ctx.model, provider: "openai-codex" };
    state.account = undefined;
    const before = resolutions.length;
    await h.handlers.get("after_provider_response")({ headers: {
      "x-codex-primary-used-percent": "93", "x-codex-primary-window-minutes": "10080" } }, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /Codex · limits unavailable/));
    assert.ok(resolutions.length > before, "headers trigger an identity-safe refresh");
    assert.doesNotMatch(footerText(h), /25%|93%|A-reserve/);
    state.account = "account-B";
    await h.handlers.get("provider_stream_event")({ provider: "openai-codex", data: { type: "codex.rate_limits",
      rate_limits: { primary: { used_percent: 94, window_minutes: 10080 } } } }, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /67% used.*B-reserve/));
    assert.doesNotMatch(footerText(h), /25%|93%|94%|A-reserve/);
    assert.deepEqual(fetches.map((call) => call.account), ["account-A", "account-B"]);
  });
});

test("OpenAI's single Codex row preserves ready, unavailable, stale, reset-due and blocked layouts", () => {
  const ready = { provider: "openai-codex", source: "Codex account", state: "ready", observedAt: now,
    windows: [{ label: "week", used: 25, reset: now + 86400_000, observedAt: now }] };
  const states = [
    [ready, /week 25% used/],
    [{ ...ready, state: "unavailable", windows: [], observedAt: undefined }, /Codex · limits unavailable/],
    [{ ...ready, observedAt: now - 11 * 60_000, windows: [{ ...ready.windows[0], observedAt: now - 11 * 60_000 }] }, /stale/],
    [{ ...ready, windows: [{ ...ready.windows[0], reset: now - 1 }] }, /reset due/],
  ];
  for (const [observation, expected] of states) for (const width of [46, 120, 180]) {
    const snapshot = { ...fixture(), provider: "openai", model: "gpt-modern", quotas: [], providerUsage: [observation] };
    const rows = mod.renderFooter(snapshot, width, theme).map(plain);
    assert.equal(rows.filter((line) => /Codex/.test(line)).length, 1);
    assert.match(rows.join("\n"), expected);
    assert.doesNotMatch(rows.join("\n"), /OpenAI · limits unavailable|diagnostic|unverified/i);
    assert.ok(rows.every((line) => visibleWidth(line) <= width));
    const blocked = mod.renderFooter({ ...snapshot, compact: true }, width, theme).map(plain);
    assert.equal(blocked.length, 1);
    assert.ok(visibleWidth(blocked[0]) <= width);
    assert.doesNotMatch(blocked[0], /Codex|ctrl\+|alt\+|limits unavailable|diagnostic/i);
  }
});

test("child chrome clears main mutable workflow and key metadata", async () => {
  const h = host();
  h.ctx.model = { provider: "test", id: "test", contextWindow: 1000 };
  h.pi.events.on("pi-plugins.footer-actions.v1", (request) => {
    request.actions["workflow.cycle"] = { label: "workflow", key: "ctrl+w", run() {} };
    request.actions["approvals.open"] = { label: "approvals", key: "ctrl+a", run() {} };
  });
  h.statuses.set("workflow-mode", "workflow: plan");
  h.statuses.set("permission-mode", "⏵⏵ auto mode on (ctrl+a to cycle)");
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    const request = { version: 1 };
    h.pi.events.emit("pi-plugins.session-chrome.v1", request);
    const session = { cwd: h.ctx.cwd, provider: "test", model: "child-model", thinking: "low",
      context: { tokens: 10, contextWindow: 1000, percent: 1 }, totals: fixture().totals };
    for (const width of [46, 120, 180]) {
      const lines = request.service.footer(session, width, theme);
      assert.equal(lines.length, 4, "read-only children select their own provider usage state");
      assert.match(lines[1], /child-model · .*reasoning low/);
      assert.match(lines[3], /test · limits unavailable/);
      assert.doesNotMatch(lines.join("\n"), /work|plan|Approvals|auto|ctrl\+w|ctrl\+a|alt\+p/);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
    }
  } finally { await h.handlers.get("session_shutdown")({}, h.ctx); }
});

const neonId = "antigravity-gemini-4-neon";
const scopedGoogleReading = (values = [10, 20, 30, 40]) => ({
  provider: "google", source: "Google Antigravity subscription", state: "ready", observedAt: now,
  windows: [
    { label: "Gemini 5h", pool: "Gemini", scope: "shared", quotaId: "gemini-5h" },
    { label: "Gemini weekly", pool: "Gemini", scope: "shared", quotaId: "gemini-weekly" },
    { label: "Neon weekly", pool: "Gemini", scope: "model", quotaId: "gemini-argon-wtu-weekly", model: neonId },
    { label: "Neon high", pool: "Gemini", scope: "variant", quotaId: "model:gemini-4-neon-high", model: neonId, variant: "gemini-4-neon-high" },
  ].map((window, i) => ({ ...window, used: values[i], reset: now + 3600_000 })),
});

test("scoped Antigravity rows retain the binding limit without adding rows or inferring an overall quota", () => {
  for (const [values, binding] of [
    [[10, 20, 100, 30], "Neon weekly 100%"],
    [[10, 20, 30, 100], "Neon high 100%"],
    [[100, 20, 30, 40], "Gemini 5h 100%"],
    [[10, 100, 30, 40], "Gemini weekly 100%"],
    [[100, 100, 100, 100], "Neon high 100%"],
    [[10, 20, 95, 30], "Neon weekly 95%"],
  ]) for (const width of [46, 120, 180]) {
    {
      const base = { ...fixture(), quotas: [], providerUsage: [scopedGoogleReading(values)] };
      const rows = mod.renderFooter(base, width, theme).map(plain);
      const withoutQuota = mod.renderFooter({ ...base, providerUsage: [] }, width, theme);
      assert.equal(rows.length, withoutQuota.length + 1);
      assert.ok(rows.every(row => visibleWidth(row) <= width));
      assert.match(rows.at(-1), /Antigravity/);
      assert.ok(rows.at(-1).includes(binding), rows.at(-1));
      assert.doesNotMatch(rows.at(-1), /overall|Google exhausted|limit reached/);
      if (width === 180) for (const label of ["Gemini 5h", "Gemini weekly", "Neon weekly", "Neon high"]) assert.ok(rows.at(-1).includes(label));
      const blocked = mod.renderFooter({ ...base, compact: true }, width, theme);
      assert.equal(blocked.length, 1);
      assert.doesNotMatch(plain(blocked[0]), /Antigravity|Neon weekly/);
    }
  }
  for (const resetDue of [false, true]) {
    const reading = scopedGoogleReading([10, 20, 100, 30]);
    reading.observedAt = now - 600_001;
    if (resetDue) reading.windows[2].reset = now - 1;
    const rows = overageRows(reading, 46);
    assert.match(rows.at(-1), resetDue ? /reset due/ : /stale/);
    assert.match(rows.at(-1), /Neon weekly 100%/);
  }
  const colors = [];
  const paint = { ...theme, fg: (color, text) => { colors.push([color, text]); return text; } };
  const full = scopedGoogleReading([10, 20, 100, 30]);
  mod.renderFooter({ ...fixture(), quotas: [], providerUsage: [full] }, 180, paint);
  assert.ok(colors.some(([color, text]) => color === "error" && text === "100%"));
  colors.length = 0;
  mod.renderFooter({ ...fixture(), quotas: [], providerUsage: [{ ...full, observedAt: now - 600_001 }] }, 180, paint);
  assert.ok(colors.some(([color, text]) => color === "muted" && text === "100%"));
  assert.ok(!colors.some(([color, text]) => color === "error" && text === "100%"));
  const unavailable = overageRows({ ...scopedGoogleReading(), state: "unavailable", windows: [] }, 46);
  assert.match(unavailable.at(-1), /Antigravity · limits unavailable/);
  assert.doesNotMatch(unavailable.at(-1), /0%/);
});

function neonResponses(url, fractions = { low: 0.7, medium: 0.8, high: 0.01 }) {
  const resetTime = new Date(Date.now() + 3600_000).toISOString();
  if (String(url).endsWith("loadCodeAssist")) return new Response(JSON.stringify({ cloudaicompanionProject: "synthetic-project" }));
  if (String(url).endsWith("retrieveUserQuotaSummary")) return new Response(JSON.stringify({ groups: [{ buckets: [
    { bucketId: "gemini-5h", remainingFraction: 0.9, resetTime },
    { bucketId: "gemini-weekly", remainingFraction: 0.8, resetTime },
    { bucketId: "gemini-argon-wtu-weekly", remainingFraction: 0.7, resetTime },
  ] }] }));
  return new Response(JSON.stringify({ models: Object.fromEntries(Object.entries(fractions).map(([level, remainingFraction]) =>
    [`gemini-4-neon-${level}`, { quotaInfo: { remainingFraction, resetTime } }])) }));
}

function physicalNeonHost() {
  const h = host();
  h.ctx.model = { provider: "google", id: neonId, api: "google", baseUrl: "https://cloudcode-pa.googleapis.com", contextWindow: 200000, reasoning: true };
  h.ctx.modelRegistry.find = () => h.ctx.model;
  h.ctx.modelRegistry.getApiKeyForProvider = async provider => provider === "google" ? "ya29.synthetic" : undefined;
  return h;
}

test("physical Neon quota follows thinking changes and child chrome never borrows another variant", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let rendering = false, level = "high";
  globalThis.fetch = async url => { assert.equal(rendering, false); calls.push(String(url)); return neonResponses(url); };
  const h = physicalNeonHost();
  h.pi.getThinkingLevel = () => level;
  h.ctx.modelRegistry.find = () => { assert.equal(rendering, false, "child render must not resolve models"); return h.ctx.model; };
  h.ctx.modelRegistry.getApiKeyForProvider = async provider => { assert.equal(rendering, false, "render must not read credentials"); return provider === "google" ? "ya29.synthetic" : undefined; };
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /Neon high 99% used/));
    const request = { version: 1 };
    h.pi.events.emit("pi-plugins.session-chrome.v1", request);
    const child = { cwd: h.ctx.cwd, provider: "google", model: neonId, thinking: "medium", context: { tokens: 0, contextWindow: 200000, percent: 0 }, totals: fixture().totals };
    const before = calls.length;
    rendering = true;
    try {
      for (const width of [46, 120, 180]) {
        assert.match(plain(request.service.footer(child, width, theme).join("\n")), /Antigravity · limits unavailable/);
        assert.doesNotMatch(plain(request.service.footer({ ...child, thinking: undefined }, width, theme).join("\n")), /Neon high 99%/);
      }
    } finally { rendering = false; }
    assert.equal(calls.length, before);
    for (const [next, expected] of [["medium", "20%"], ["low", "30%"]]) {
      level = next;
      await h.handlers.get("thinking_level_select")({ level: next }, h.ctx);
      assert.doesNotMatch(footerText(h), /Neon high 99%/);
      await vi.waitFor(() => assert.ok(footerText(h).includes(`Neon ${next} ${expected} used`), footerText(h)));
      const own = plain(request.service.footer({ ...child, thinking: next }, 180, theme).join("\n"));
      assert.ok(own.includes(`Neon ${next} ${expected} used`));
    }
    assert.equal(calls.filter(url => url.endsWith("fetchAvailableModels")).length, 3);
    await h.commands.get("status").handler("details", h.ctx);
    assert.match(h.notices.at(-1), /Neon low \[variant; gemini-4-neon-low\] 30% used/);
    assert.doesNotMatch(h.notices.at(-1), /Gemini Gemini|ya29\.synthetic/);
  } finally { await h.handlers.get("session_shutdown")({}, h.ctx); globalThis.fetch = originalFetch; }
});

test("physical Neon rejects unknown, unsupported and non-reasoning mappings instead of reading medium", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("unknown variant must not request quota"); };
  try {
    for (const overrides of [
      { thinkingLevelMap: { high: "unrecognized" } },
      { thinkingLevelMap: Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(level => [level, null])) },
      { reasoning: false },
    ]) {
      const h = physicalNeonHost();
      h.pi.getThinkingLevel = () => "high";
      Object.assign(h.ctx.model, overrides);
      try {
        await h.handlers.get("session_start")({}, h.ctx);
        await vi.waitFor(() => assert.match(footerText(h), /Antigravity · limits unavailable/));
        await h.commands.get("status").handler("details", h.ctx);
        assert.match(h.notices.at(-1), /exact Neon reasoning/);
        assert.doesNotMatch(footerText(h), /Neon medium|0% used/);
      } finally { await h.handlers.get("session_shutdown")({}, h.ctx); }
    }
    assert.equal(requests, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("a late old Neon variant response cannot republish after a thinking change", async () => {
  const originalFetch = globalThis.fetch;
  let releaseHigh, startedHigh;
  const highStarted = new Promise(resolve => { startedHigh = resolve; });
  const pendingHigh = new Promise(resolve => { releaseHigh = resolve; });
  let modelReads = 0, level = "high";
  globalThis.fetch = async url => {
    if (String(url).endsWith("fetchAvailableModels") && modelReads++ === 0) { startedHigh(); return pendingHigh; }
    return neonResponses(url);
  };
  const h = physicalNeonHost();
  h.pi.getThinkingLevel = () => level;
  try {
    await h.handlers.get("session_start")({}, h.ctx);
    await highStarted;
    level = "medium";
    await h.handlers.get("thinking_level_select")({ level }, h.ctx);
    await vi.waitFor(() => assert.match(footerText(h), /Neon medium 20% used/));
    releaseHigh(neonResponses("fetchAvailableModels"));
    await settle(); await settle();
    assert.match(footerText(h), /Neon medium 20% used/);
    assert.doesNotMatch(footerText(h), /Neon high 99%/);
  } finally { releaseHigh(neonResponses("fetchAvailableModels")); await h.handlers.get("session_shutdown")({}, h.ctx); globalThis.fetch = originalFetch; }
});

test("model row hint falls back to the effort-cycle key when the model picker has none", () => {
  const theme = getThemeByName("dark");
  const base = controlledFixture();
  const modelRow = (layout) => layout.lines.findIndex((line) => line.includes(mod.ICONS.model));
  const both = mod.layoutFooter({ ...base, primaryKeys: { ...base.primaryKeys, reasoning: "ctrl+t" } }, 180, theme);
  assert.match(plain(both.lines[modelRow(both)]), / · alt\+p$/u, "the model picker's key keeps priority");
  const fallback = mod.layoutFooter({ ...base, primaryKeys: { ...base.primaryKeys, model: undefined, reasoning: "ctrl+t" } }, 180, theme);
  const row = modelRow(fallback);
  assert.match(plain(fallback.lines[row]), / · ctrl\+t$/u);
  const hint = fallback.hits.find((hit) => hit.row === row && hitText(fallback, hit) === "ctrl+t");
  assert.equal(hint?.action, "reasoning.cycle");
  const noReasoning = mod.layoutFooter({ ...base, thinking: undefined, primaryKeys: { ...base.primaryKeys, model: undefined, reasoning: "ctrl+t" } }, 180, theme);
  assert.doesNotMatch(plain(noReasoning.lines[modelRow(noReasoning)]), /ctrl\+t/u, "no effort hint for a model without reasoning");
});

test("configured effort keys step reasoning up and down without wrapping", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-footer-effort-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let h;
  try {
    assert.deepEqual(mod.readEffortKeys(path.join(dir, "pi-status-footer.json")), {}, "absent config binds nothing");
    await writeFile(path.join(dir, "pi-status-footer.json"), JSON.stringify({ effortKeys: { up: "Ctrl+Right", down: "off" } }));
    assert.deepEqual(mod.readEffortKeys(path.join(dir, "pi-status-footer.json")), { up: "ctrl+right" });
    await writeFile(path.join(dir, "pi-status-footer.json"), JSON.stringify({ effortKeys: { up: "ctrl+right", down: "ctrl+left" } }));
    const shortcuts = new Map();
    let level = "low";
    const realDefault = mod.default;
    h = host([], dir, "rpc");
    // host() already ran the factory; run it again on a pi that records shortcuts.
    Object.assign(h.pi, {
      registerShortcut(key, options) { shortcuts.set(key, options); },
      getThinkingLevel: () => level, setThinkingLevel(value) { level = value; },
    });
    realDefault(h.pi);
    assert.deepEqual([...shortcuts.keys()].sort(), ["ctrl+left", "ctrl+right"]);
    await h.handlers.get("session_start")({}, h.ctx);
    const press = async (key) => { shortcuts.get(key).handler(h.ctx); await new Promise((r) => setImmediate(r)); };
    await press("ctrl+right");
    assert.equal(level, "medium");
    await press("ctrl+left"); await press("ctrl+left");
    assert.equal(level, "minimal");
    for (let i = 0; i < 8; i++) await press("ctrl+left");
    assert.equal(level, "off", "down stops at the lowest level");
  } finally {
    await h?.handlers.get("session_shutdown")?.({}, h.ctx);
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
});
