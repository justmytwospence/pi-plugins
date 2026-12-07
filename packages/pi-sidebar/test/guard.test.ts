import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findBlockedCommandSegment } from "../src/bash-policy.ts";
import { judgeCall, type GuardHost } from "../src/guard.ts";

let agentDir: string;
beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "sidebar-guard-system1-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(agentDir, { recursive: true, force: true });
});
const select = (backend: string) => writeFileSync(join(agentDir, "system1.json"), JSON.stringify({ backend }));

function host(options: { probability?: number; jev?: boolean; tools?: Record<string, object>; guarded?: boolean; failure?: string; missingAnswer?: boolean } = {}) {
  const asked: Array<Record<string, unknown>> = [];
  const registry = options.jev === false
    ? undefined
    : {
        findOfType: (_type: string, provider: string, id: string) => ({ provider, id, api: provider === "system1-openai" ? "openai-decisions" : "typesafe", baseUrl: "https://api.openai.com/v1" }),
        classify: async (_model: unknown, context: { state: Record<string, unknown> }) => {
          asked.push(context.state);
          return { answers: options.missingAnswer ? {} : { q: { type: "bool", probability: options.probability ?? 0.01 } },
            stopReason: options.failure ? "error" : "stop", ...(options.failure ? { errorMessage: options.failure } : {}) };
        },
      };
  const value: GuardHost = {
    cwd: "/repo",
    registry,
    tool: (name) => (options.tools?.[name] ? ({ name, description: `${name} tool`, ...options.tools[name] } as never) : undefined),
    subagentsGuarded: () => options.guarded ?? true,
  };
  return { host: value, asked };
}

describe("judgeCall", () => {
  it("refuses tools that change files or shared state", async () => {
    for (const tool of ["edit", "write", "todo", "ask_user_question", "enter_plan_mode", "exit_plan_mode", "herdr", "herdr_child"]) {
      const verdict = await judgeCall(tool, {}, host().host);
      expect(verdict.allowed, tool).toBe(false);
      if (!verdict.allowed) expect(verdict.reason).toMatch(/read-only/);
    }
  });

  it("allows reading, web, codemode and its own background-job tools without asking Jev", async () => {
    const h = host();
    for (const tool of ["read", "grep", "find", "ls", "web_search", "fetch_content", "get_search_content", "source_check", "web_enable", "codemode", "tool_search", "bg_wait", "bg_logs", "sidebar_agents", "sidebar_transcript"]) {
      expect((await judgeCall(tool, {}, h.host)).allowed, tool).toBe(true);
    }
    expect(h.asked).toEqual([]);
  });

  it("lets a tool's owner open its reads (herdr list), leaving its other calls refused", async () => {
    const h = host();
    h.host.readOnlyCall = (tool, input) => (tool === "herdr" ? (input as { action?: string }).action === "list" : undefined);
    expect(await judgeCall("herdr", { action: "list" }, h.host)).toEqual({ allowed: true, why: "read-only call" });
    expect((await judgeCall("herdr", { action: "send" }, h.host)).allowed).toBe(false);
    expect(h.asked).toEqual([]);
  });

  it("follows MCP-style hints", async () => {
    const h = host({ tools: { mcp__db__query: { annotations: { readOnlyHint: true } }, mcp__db__drop: { annotations: { destructiveHint: true } } } });
    expect((await judgeCall("mcp__db__query", {}, h.host)).allowed).toBe(true);
    expect((await judgeCall("mcp__db__drop", {}, h.host)).allowed).toBe(false);
  });

  it("runs read-only shell commands, and asks Jev about the rest", async () => {
    const quiet = host({ probability: 0.9 });
    expect((await judgeCall("bash", { command: "rg -n -i durable docs 2>/dev/null | head" }, quiet.host)).allowed).toBe(true);
    expect(quiet.asked).toEqual([]);
    const refused = await judgeCall("bash", { command: "npm install" }, quiet.host);
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) expect(refused.reason).toMatch(/90% likely/);
    expect(quiet.asked[0]).toMatchObject({ tool: "bash", arguments: JSON.stringify({ command: "npm install" }) });
    const fine = host({ probability: 0.3 });
    expect((await judgeCall("bash", { command: "node --version" }, fine.host)).allowed).toBe(true);
  });

  it("judges background commands the same way", async () => {
    expect((await judgeCall("bg_run", { command: "rg foo src", kind: "job" }, host({ probability: 0.9 }).host)).allowed).toBe(true);
    expect((await judgeCall("bg_run", { command: "npm run build", kind: "job" }, host({ probability: 0.9 }).host)).allowed).toBe(false);
  });

  it("asks Jev about unfamiliar tools, and refuses when Jev is unavailable", async () => {
    expect((await judgeCall("mcp__notes__search", { q: "x" }, host({ probability: 0.02 }).host)).allowed).toBe(true);
    expect((await judgeCall("mcp__notes__create", { title: "x" }, host({ probability: 0.95 }).host)).allowed).toBe(false);
    const offline = await judgeCall("mcp__notes__search", {}, host({ jev: false }).host);
    expect(offline.allowed).toBe(false);
    if (!offline.allowed) expect(offline.reason).toMatch(/could not be confirmed/);
  });

  it.each(["jev", "openai-decisions"])("keeps %s fail-closed for invalid and unavailable judgments", async (backend) => {
    select(backend);
    for (const options of [{ probability: -0.1 }, { probability: 1.1 }, { probability: NaN }, { missingAnswer: true }, { failure: "429 quota exhausted" }, { jev: false }]) {
      const verdict = await judgeCall("mcp__unknown__call", {}, host(options).host);
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) expect(verdict.reason).toMatch(/could not be confirmed/);
    }
    expect((await judgeCall("mcp__unknown__call", {}, host({ probability: 0.49 }).host)).allowed).toBe(true);
    expect((await judgeCall("mcp__unknown__call", {}, host({ probability: 0.5 }).host)).allowed).toBe(false);
  });

  it.each([undefined, -0.1, 1.1, NaN, Infinity])("refuses an unconfirmed fallback probability of %s after primary exhaustion", async (probability) => {
    writeFileSync(join(agentDir, "system1.json"), JSON.stringify({ waterfall: ["jev", "openai-decisions"] }));
    const h = host();
    const classify = vi.fn(async (model: { provider: string }) => model.provider === "typesafe"
      ? { answers: {}, stopReason: "error", errorMessage: "quota exhausted" }
      : { answers: probability === undefined ? {} : { q: { type: "bool", probability } }, stopReason: "stop" });
    h.host.registry = { ...(h.host.registry as object), classify };
    const verdict = await judgeCall("mcp__unknown__call", {}, h.host);
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toMatch(/could not be confirmed/);
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it.each([0.49, 0.5, 0.99])("uses the actual fallback probability of %s without weakening the threshold", async (probability) => {
    writeFileSync(join(agentDir, "system1.json"), JSON.stringify({ waterfall: ["jev", "openai-decisions"] }));
    const h = host();
    const classify = vi.fn(async (model: { provider: string }) => model.provider === "typesafe"
      ? { answers: {}, stopReason: "error", errorMessage: "quota exhausted" }
      : { answers: { q: { type: "bool", probability } }, stopReason: "stop" });
    h.host.registry = { ...(h.host.registry as object), classify };
    expect((await judgeCall("mcp__unknown__call", {}, h.host)).allowed).toBe(probability < 0.5);
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("keeps whole-chain operational exhaustion fail-closed", async () => {
    writeFileSync(join(agentDir, "system1.json"), JSON.stringify({ waterfall: ["jev", "openai-decisions"] }));
    const h = host({ failure: "quota exhausted" });
    const verdict = await judgeCall("mcp__unknown__call", {}, h.host);
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toMatch(/could not be confirmed/);
    expect(h.asked).toHaveLength(2);
  });

  it("never bypasses a valid unsafe judgment", async () => {
    writeFileSync(join(agentDir, "system1.json"), JSON.stringify({ waterfall: ["openai-decisions", "jev"] }));
    const h = host({ probability: 0.99 });
    expect((await judgeCall("mcp__unknown__call", {}, h.host)).allowed).toBe(false);
    expect(h.asked).toHaveLength(1);
  });

  it("asks the next provider after a refusal and stays closed when every provider refuses", async () => {
    writeFileSync(join(agentDir, "system1.json"), JSON.stringify({ waterfall: ["openai-decisions", "jev"] }));
    const h = host({ failure: "OpenAI Decisions refused to answer q" });
    expect((await judgeCall("mcp__unknown__call", {}, h.host)).allowed).toBe(false);
    expect(h.asked).toHaveLength(2);
  });

  it("refuses a pending call after the backend changes", async () => {
    let complete!: (result: unknown) => void;
    const h = host();
    h.host.registry = { findOfType: () => ({}), classify: () => new Promise((resolve) => { complete = resolve; }) };
    const pending = judgeCall("mcp__unknown__call", {}, h.host);
    select("openai-decisions");
    complete({ answers: { q: { type: "bool", probability: 0 } }, stopReason: "stop" });
    const verdict = await pending;
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toMatch(/changed/);
  });

  it("refuses process control and workflow authority regardless of hints or Jev", async () => {
    const tools = ["bg_kill", "ask_planner", "planner_answer", "plan_ask_planner", "plan_submit_merged", "plan_mode_question", "plan_mode_complete"];
    const h = host({ probability: 0, tools: Object.fromEntries(tools.map((name) => [name, { annotations: { readOnlyHint: true } }])) });
    for (const tool of tools) expect((await judgeCall(tool, {}, h.host)).allowed, tool).toBe(false);
    expect(h.asked).toEqual([]);
  });

  it("keeps observational subagent calls without guard propagation but rejects controls deterministically", async () => {
    const h = host({ probability: 0, guarded: false, tools: { subagent: { annotations: { readOnlyHint: true } } } });
    for (const action of ["status", "result"]) expect((await judgeCall("subagent", { action, id: "child" }, h.host)).allowed).toBe(true);
    for (const action of ["steer", "stop", "resume", "unknown"]) expect((await judgeCall("subagent", { action, id: "child" }, h.host)).allowed).toBe(false);
    expect((await judgeCall("subagent", { task: "research" }, h.host)).allowed).toBe(false);
    expect(h.asked).toEqual([]);
  });

  it("refuses worktree creation for single, parallel and chained research", async () => {
    const h = host({ probability: 0 });
    for (const input of [{ task: "research", worktree: true }, { tasks: [{ task: "research", worktree: true }] }, { chain: [{ task: "research", worktree: true }] }]) {
      expect((await judgeCall("subagent", input, h.host)).allowed).toBe(false);
    }
    for (const input of [{ task: "research", worktree: false }, { tasks: [{ task: "research" }] }, { chain: [{ task: "research" }] }]) {
      expect((await judgeCall("subagent", input, h.host)).allowed).toBe(true);
    }
    expect(h.asked).toEqual([]);
  });

  it("starts subagents only when they will run under the same guard", async () => {
    expect((await judgeCall("subagent", { task: "find X" }, host({ guarded: true }).host)).allowed).toBe(true);
    expect((await judgeCall("subagent", { task: "find X" }, host({ guarded: false }).host)).allowed).toBe(false);
  });
});

describe("Sidebar's shell policy", () => {
  const allowed = (command: string) => findBlockedCommandSegment(command, {}, "/repo") === undefined;

  it("reads as freely as main", () => {
    for (const command of [
      'rg -n -i "durable" /opt/x/docs',
      'D=/opt/x; grep -rli "durable" $D/docs $D/README.md 2>/dev/null | head',
      "ls *.md",
      "cd packages && git log --oneline -3",
      "wc -l < README.md",
      "cat a 2>&1 | head",
      "ls $HOME",
    ]) expect(allowed(command), command).toBe(true);
  });

  it("still refuses changes, substitution and unknown variables", () => {
    for (const command of [
      "sed -i s/a/b/ f",
      "echo hi > out.txt",
      "echo hi >> out.txt",
      "echo $(rm -rf x)",
      "echo `id`",
      "rm -rf build",
      "grep x $UNKNOWN",
      "X=-delete; find . $X",
      "git commit -m x",
    ]) expect(allowed(command), command).toBe(false);
  });
});

describe("the gate's verdict on shell commands", () => {
  it("its yes runs a command without Jev; its no goes to Jev even when the local policy would allow it", async () => {
    const h = host({ probability: 0.01 });
    const reads = vi.fn((command: string): boolean | undefined => (command === "make check" ? true : command === "git status" ? false : undefined));
    h.host.shellReads = reads;
    // The gate's yes: no judgment, though this package's own policy cannot clear it.
    expect(await judgeCall("bash", { command: "make check" }, h.host)).toEqual({ allowed: true, why: "read-only command" });
    expect(h.asked).toHaveLength(0);
    // The gate's no: the local policy is skipped and the one Jev question decides.
    expect(await judgeCall("bash", { command: "git status" }, h.host)).toMatchObject({ allowed: true });
    expect(h.asked).toHaveLength(1);
    const refused = host({ probability: 0.99 });
    refused.host.shellReads = () => false;
    expect(await judgeCall("bash", { command: "git status" }, refused.host)).toMatchObject({ allowed: false });
    // No answer: this package's policy, as before.
    expect(await judgeCall("bash", { command: "rg foo" }, h.host)).toEqual({ allowed: true });
    expect(h.asked).toHaveLength(1);
    expect(reads).toHaveBeenCalledWith("rg foo");
  });

  it("the gate is not asked about PowerShell, which it does not parse", async () => {
    const h = host();
    h.host.shellReads = vi.fn(() => false);
    await judgeCall("powershell", { command: "Get-ChildItem" }, h.host);
    expect(h.host.shellReads).not.toHaveBeenCalled();
  });
});
