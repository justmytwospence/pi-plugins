import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import toolGate from "../src/index.ts";
import { createShellGate } from "../src/shell-gate.ts";
import { harness } from "./harness.ts";

const event = () => ({ type: "tool_call", toolName: "bash", toolCallId: "same", input: { command: "pwd" } }) as any;
const context = () => ({ sessionManager: { getSessionId: () => "session" } }) as any;

describe("shell gate handoff", () => {
  it.each(["native", "check"] as const)("shares a decision in %s-first order and consumes the pair", async first => {
    const decide = vi.fn(async () => undefined);
    const gate = createShellGate(decide, () => 1);
    const e = event(), ctx = context();
    const a = first === "native" ? await gate.native(e, ctx) : await gate.check(e, ctx);
    const b = first === "native" ? await gate.check(e, ctx) : await gate.native(e, ctx);
    expect(first === "native" ? b : a).toMatchObject({ kind: "allowed" });
    expect(decide).toHaveBeenCalledTimes(1);
    await gate.native(e, ctx);
    expect(decide).toHaveBeenCalledTimes(2);
  });
  it("keeps distinct events separate even with the same ID and preserves blocks and errors", async () => {
    const block = { block: true, reason: "no" };
    const decide = vi.fn(async () => block);
    const gate = createShellGate(decide, () => 1), ctx = context(), a = event(), b = event();
    await Promise.all([gate.native(a, ctx), gate.native(b, ctx)]);
    expect(await gate.check(a, ctx)).toEqual({ kind: "blocked", result: block });
    expect(await gate.check(b, ctx)).toEqual({ kind: "blocked", result: block });
    expect(decide).toHaveBeenCalledTimes(2);
    const broken = createShellGate(async () => { throw new Error("failed"); }, () => 1);
    await expect(broken.check(event(), ctx)).rejects.toThrow("failed");
  });
  it.each(["native", "check"] as const)("blocks a changed tool in %s-first order", async first => {
    const gate = createShellGate(async () => undefined, () => 1), e = event(), ctx = context();
    if (first === "native") await gate.native(e, ctx); else await gate.check(e, ctx);
    e.toolName = "read";
    const result = first === "native" ? await gate.check(e, ctx) : await gate.native(e, ctx);
    expect(result).toMatchObject(first === "native" ? { kind: "blocked" } : { block: true });
  });
  it("fences revisions, input, session and unserializable inputs", async () => {
    let revision: number | null = 1, session = "one";
    const ctx = { sessionManager: { getSessionId: () => session } } as any;
    const gate = createShellGate(async () => undefined, () => revision);
    for (const change of [(e: any) => { e.input.command = "other"; }, () => { revision = 2; }, () => { session = "two"; }]) {
      revision = 1; session = "one";
      const e = event(); await gate.native(e, ctx); change(e);
      expect(await gate.check(e, ctx)).toMatchObject({ kind: "blocked" });
    }
    const e = event(); e.input.self = e.input;
    await gate.native(e, ctx);
    expect(await gate.check(e, ctx)).toMatchObject({ kind: "blocked" });
    revision = null;
    expect(await gate.check(event(), ctx)).toEqual({ kind: "unavailable" });
  });
  it.each(["native", "check"] as const)("shares a real approval dialog in %s-first order", async first => {
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "shell-gate-")));
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(cwd, "pi"));
    try {
      const h = harness({ nonGitCwd: cwd }); toolGate(h.pi);
      const ctx = h.ctx({ cwd });
      await h.emit("session_start", {}, ctx);
      await h.commands.get("approvals").handler("manual", ctx);
      let check: any;
      h.pi.events.emit("pifi.shell-gate.v1", { offer: (value: any) => { check = value; } });
      const e = event(); e.input.command = "npm publish";
      ctx.ui.selectAnswers.push("Allow once");
      const native = () => h.emit("tool_call", e, ctx);
      const local = () => check(e, ctx);
      if (first === "native") { await native(); expect(await local()).toMatchObject({ kind: "allowed" }); }
      else { expect(await local()).toMatchObject({ kind: "allowed" }); await native(); }
      expect(ctx.ui.selects).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); }
  });
  it("settles an aborted check and ignores a late session grant without a remote mirror", async () => {
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "shell-gate-")));
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(cwd, "pi"));
    try {
      const h = harness({ nonGitCwd: cwd }); toolGate(h.pi);
      const controller = new AbortController();
      const ctx = h.ctx({ cwd, mode: "rpc", signal: controller.signal });
      await h.emit("session_start", {}, ctx);
      await h.commands.get("approvals").handler("manual", ctx);
      let check: any;
      h.pi.events.emit("pifi.shell-gate.v1", { offer: (value: any) => { check = value; } });
      let respond!: (value: string) => void;
      let opened!: () => void;
      const shown = new Promise<void>(resolve => { opened = resolve; });
      ctx.ui.select = vi.fn((_title: string, _options: string[], opts: any) => {
        expect(opts.signal).toBe(controller.signal);
        opened();
        return new Promise<string>(resolve => { respond = resolve; });
      });
      const e = event(); e.input.command = "npm publish";
      const pending = check(e, ctx);
      await shown;
      controller.abort();
      expect(await pending).toMatchObject({ kind: "blocked" });
      respond("Allow for this session");
      await Promise.resolve();
      const next = h.ctx({ cwd, mode: "rpc" });
      next.ui.selectAnswers.push("Allow once");
      const again = event(); again.input.command = e.input.command;
      expect(await check(again, next)).toMatchObject({ kind: "allowed" });
      expect(next.ui.selects).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); }
  });
  it("registers synchronous offers only during a live non-bypass session", async () => {
    const h = harness(); toolGate(h.pi);
    const ctx = h.ctx(); const offers: any[] = [];
    const query = () => h.pi.events.emit("pifi.shell-gate.v1", { offer: (check: any) => offers.push(check) });
    query(); expect(offers).toHaveLength(0);
    await h.emit("session_start", {}, ctx);
    query(); expect(offers).toHaveLength(1);
    expect(await offers[0]({ ...event(), toolName: "read" }, ctx)).toEqual({ kind: "unavailable" });
    await h.commands.get("approvals").handler("yolo", ctx);
    query(); expect(offers).toHaveLength(1);
    expect(await offers[0](event(), ctx)).toEqual({ kind: "unavailable" });
    await h.commands.get("approvals").handler("auto", ctx);
    query(); expect(offers).toHaveLength(2);
    await h.emit("session_shutdown", {}, ctx);
    query(); expect(offers).toHaveLength(2);
    expect(await offers[0](event(), ctx)).toEqual({ kind: "unavailable" });
  });
});
