// The turn's end with async calls running: pi-subagents keeps the turn open (so Herdr, tmux and Pi
// show it working) and delivers the result into the same run; with pi-bg present it only publishes
// each call as `settle` outside work and pi-bg does the waiting.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createEventBus } from "pi-coding-agent-1-4";
import bg from "../../pi-bg/src/index.ts";
import { Child } from "../src/child.ts";
import subagents from "../src/index.ts";
import { WORKING_MESSAGE_EVENT } from "../src/working-message.ts";
import { harness } from "./harness.ts";
import { fakeUI, normalFocus } from "./ui-helpers.ts";

const explicit = { agent: "general", model: "p/m", thinking: "low" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function runtime(options: { bg?: boolean; realBg?: boolean; mode?: string } = {}) {
  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(path.join(tmpdir(), "subagents-settle-")));
  const cwd = mkdtempSync(path.join(tmpdir(), "subagents-settle-cwd-"));
  const children: Child[] = [];
  vi.spyOn(Child.prototype, "start").mockImplementation(function (this: Child) {
    children.push(this);
    return this;
  });
  const h = harness();
  let tool: any;
  const tools = new Map<string, any>();
  h.pi.registerTool = (t: any) => { tools.set(t.name, t); if (t.name === "subagent") tool = t; };
  const events: Array<{ name: string; data: any }> = [];
  const listeners = new Map<string, Array<(data: any) => void>>();
  h.pi.events = {
    emit: (name: string, data: any) => {
      events.push({ name, data });
      if (name === "bg:probe" && options.bg) data.reply?.();
      for (const fn of listeners.get(name) ?? []) fn(data);
    },
    on: (name: string, fn: (data: any) => void) => { listeners.set(name, [...(listeners.get(name) ?? []), fn]); return () => undefined; },
  };
  if (options.realBg) h.pi.events = createEventBus();
  subagents(h.pi);
  if (options.realBg) bg(h.pi);
  const working: Array<string | undefined> = [];
  const visible: boolean[] = [];
  const ui = Object.assign(fakeUI(), {
    setWorkingMessage: (m?: string) => { working.push(m); },
    setWorkingVisible: (v: boolean) => { visible.push(v); },
  });
  const state = { idle: false, pending: false };
  const ctx = h.ctx({ cwd, ui, mode: options.mode ?? "tui", model: { provider: "p", id: "m" }, isIdle: () => state.idle, hasPendingMessages: () => state.pending });
  await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const run = (params: any) => tool.execute("call", params, undefined, undefined, ctx);
  /** Like Pi's emitBoundary: each handler sees the entries and continue proposed so far. */
  const boundary = async (over: Record<string, unknown> = {}) => {
    let entries: any[] = [];
    let cont = false;
    for (const handler of h.handlers.get("agent_before_settle") ?? []) {
      const r = (await handler({ type: "agent_before_settle", outcome: "completed", entries, continue: cont, context: { canContinue: false }, ...over }, ctx)) as any;
      if (r?.entries !== undefined) entries = r.entries;
      if (r?.continue !== undefined) cont = r.continue;
    }
    return { entries, continue: cont };
  };
  /** The same for `turn_end`: `over` seeds what earlier handlers proposed. */
  const turnEnd = async (over: { outcome?: string; entries?: any[]; continue?: boolean } = {}, eventCtx: any = ctx) => {
    let entries = over.entries ?? [];
    let cont = over.continue ?? false;
    for (const handler of h.handlers.get("turn_end") ?? []) {
      const r = (await handler({ type: "turn_end", outcome: over.outcome ?? "completed", entries, continue: cont, context: { canContinue: true } }, eventCtx)) as any;
      if (r?.entries !== undefined) entries = r.entries;
      if (r?.continue !== undefined) cont = r.continue;
    }
    return { entries, continue: cont };
  };
  const settled = async () => { for (const handler of h.handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled" }, ctx); };
  const finish = async (index = 0) => { (children[index] as any).finish("done"); await tick(); };
  const shutdown = () => h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  return { h, ui, ctx, state, run, boundary, turnEnd, settled, finish, shutdown, events, working, visible, children, tools };
}

test("keeps the turn open until the async call ends, then continues the run with its result", async () => {
  const rt = await runtime();
  await rt.run({ ...explicit, task: "audit thing", async: true });
  setTimeout(() => void rt.finish(), 50);
  const r = await rt.boundary();
  expect(r.continue).toBe(true);
  expect(r.entries).toHaveLength(1);
  expect(r.entries[0].type).toBe("custom_message");
  expect(r.entries[0].customType).toBe("subagent-result");
  expect(r.entries[0].content).toMatch(/^Subagent "audit thing" finished after/u);
  const waits = rt.events.filter((e) => e.name === "herdr:waiting").map((e) => e.data);
  expect(waits).toEqual([{ active: true, label: 'subagent "audit thing"', id: waits[0].id }, { active: false, id: waits[0].id }]);
  const claims = rt.events.filter((e) => e.name === WORKING_MESSAGE_EVENT).map((e) => e.data);
  expect(claims[0].message).toBe('Waiting on subagent "audit thing"…');
  expect(claims.at(-1)).toEqual({ owner: claims[0].owner });
  expect(rt.visible).toEqual([true]);
  rt.state.idle = true;
  await rt.settled();
  expect(rt.visible).toEqual([true, false, true]);
  // Delivered in the run: no message follows.
  expect(rt.h.messages).toEqual([]);
  await rt.shutdown();
});

test("keeps entries proposed by earlier handlers", async () => {
  const rt = await runtime();
  await rt.run({ ...explicit, task: "keep entries", async: true });
  setTimeout(() => void rt.finish(), 50);
  const prev = { type: "custom_message", customType: "other", content: "earlier", display: true };
  const r = await rt.boundary({ entries: [prev] });
  expect(r.entries).toHaveLength(2);
  expect(r.entries[0]).toBe(prev);
  expect(r.continue).toBe(true);
  await rt.shutdown();
});

test("does not wait with nothing running, after an abort, with queued messages, outside the TUI, or with pi-bg loaded", async () => {
  const none = await runtime();
  expect(await none.boundary()).toEqual({ entries: [], continue: false });
  await none.run({ ...explicit, task: "still running", async: true });
  expect((await none.boundary({ outcome: "aborted" })).continue).toBe(false);
  none.state.pending = true;
  expect((await none.boundary()).continue).toBe(false);
  expect(none.events.some((e) => e.name === "herdr:waiting")).toBe(false);
  await none.shutdown();

  const rpc = await runtime({ mode: "rpc" });
  await rpc.run({ ...explicit, task: "headless", async: true });
  expect((await rpc.boundary()).continue).toBe(false);
  await rpc.shutdown();

  const withBg = await runtime({ bg: true });
  await withBg.run({ ...explicit, task: "bg waits", async: true });
  const started = Date.now();
  expect((await withBg.boundary()).continue).toBe(false);
  expect(Date.now() - started).toBeLessThan(200);
  expect(withBg.events.some((e) => e.name === "herdr:waiting")).toBe(false);
  await withBg.shutdown();
});

test("Esc ends the wait; the result then arrives as a message, once", async () => {
  const rt = await runtime();
  await rt.run({ ...explicit, task: "interrupted", async: true });
  setTimeout(() => rt.ui.press("\x1b"), 50);
  expect((await rt.boundary()).continue).toBe(false);
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toHaveLength(0);
  await rt.finish();
  expect(rt.h.messages).toHaveLength(1);
  expect(rt.h.messages[0].message.content).toMatch(/^Subagent "interrupted" finished after/u);
  expect(rt.h.messages[0].opts).toEqual({ triggerTurn: false });
  await rt.settled();
  expect(rt.h.messages).toHaveLength(1);
  await rt.shutdown();
});

test("a queued user message interrupts the wait and the late result stays quiet", async () => {
  const rt = await runtime();
  await rt.run({ ...explicit, task: "new user message", async: true });
  setTimeout(() => { rt.state.pending = true; }, 50);
  expect((await rt.boundary()).continue).toBe(false);
  rt.state.idle = true;
  await rt.settled();
  await rt.finish();
  expect(rt.h.messages).toHaveLength(1);
  expect(rt.h.messages[0].opts).toEqual({ triggerTurn: false });
  await rt.shutdown();
});

test("does not drain a result into a different session", async () => {
  const rt = await runtime();
  await rt.run({ ...explicit, task: "bound session", async: true });
  await rt.finish();
  rt.state.idle = true;
  const other = { ...rt.ctx, sessionManager: { getSessionId: () => "other" } };
  await rt.h.emit("agent_settled", {}, other);
  expect(rt.h.messages).toEqual([]);
  await rt.settled();
  expect(rt.h.messages).toHaveLength(1);
  await rt.shutdown();
});

test.each([false, true])("a result due during the turn goes into the run at the boundary (pi-bg present: %s)", async (bg) => {
  const rt = await runtime({ bg });
  await rt.run({ ...explicit, task: "due early", async: true });
  await rt.finish();
  expect(rt.h.messages).toEqual([]);
  const r = await rt.boundary();
  expect(r.continue).toBe(true);
  expect(r.entries).toHaveLength(1);
  expect(r.entries[0].content).toMatch(/^Subagent "due early" finished after/u);
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toEqual([]);
  await rt.shutdown();
});

test("reading a queued result removes it from the parallel pi-bg call report", async () => {
  const rt = await runtime({ bg: true });
  const started = await rt.run({ ...explicit, task: "read before settle", async: true });
  const id = started.details.runs[0].id;
  await rt.finish();
  const call = rt.events.find((e) => e.name === "bg:external" && /^subagent-call:/u.test(e.data.id))!.data.id;
  expect(rt.events.filter((e) => e.name === "bg:external" && e.data.id === call).at(-1)!.data.result).toContain("read before settle");
  await rt.run({ action: "result", id });
  expect(rt.events.filter((e) => e.name === "bg:external" && e.data.id === call).at(-1)!.data.result).toBeUndefined();
  expect(rt.events).toContainEqual({ name: "bg:external-consumed", data: { id: `subagent:${id}` } });
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toEqual([]);
  await rt.shutdown();
});

test("real pi-bg and subagents deduplicate partial reads after quiet delivery", async () => {
  const rt = await runtime({ realBg: true });
  let call = "";
  rt.h.pi.events.on("bg:external", (data: any) => { if (data.id.startsWith("subagent-call:")) call = data.id; });
  const started = await rt.run({ tasks: ["first member", "second member"].map((task) => ({ ...explicit, task })), async: true });
  await rt.finish(0);
  await rt.finish(1);
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toHaveLength(1);
  await rt.run({ action: "result", id: started.details.runs[0].id });
  const wait = (id: string) => rt.tools.get("bg_wait").execute("wait", { id }, undefined, undefined, rt.ctx);
  const remaining = JSON.stringify(await wait(call));
  expect(remaining).not.toContain("first member");
  expect(remaining).toContain("second member");
  expect(JSON.stringify(await wait(call))).not.toContain("second member");
  const member = await wait(`subagent:${started.details.runs[1].id}`);
  expect(member.content).toHaveLength(1);
  expect(member.content[0].text).toContain("done");
  await rt.shutdown();
});

test("real bg_wait racing a parallel completion excludes an already consumed member", async () => {
  const rt = await runtime({ realBg: true });
  let call = "";
  rt.h.pi.events.on("bg:external", (data: any) => { if (data.id.startsWith("subagent-call:")) call = data.id; });
  const started = await rt.run({ tasks: ["early member", "late member"].map((task) => ({ ...explicit, task })), async: true });
  const waiting = rt.tools.get("bg_wait").execute("wait", { id: call }, undefined, undefined, rt.ctx);
  await rt.finish(0);
  await rt.run({ action: "result", id: started.details.runs[0].id });
  await rt.finish(1);
  const result = JSON.stringify(await waiting);
  expect(result).not.toContain("early member");
  expect(result).toContain("late member");
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toEqual([]);
  await rt.shutdown();
});

test("with pi-bg present each call is settle outside work, and consuming it suppresses the message", async () => {
  const rt = await runtime({ bg: true });
  await rt.run({ ...explicit, task: "published", async: true });
  const running = rt.events.find((e) => e.name === "bg:external" && /^subagent-call:\d+$/u.test(e.data.id));
  expect(running?.data).toMatchObject({ state: "running", settle: true, label: 'subagent "published"' });
  await rt.finish();
  const done = rt.events.filter((e) => e.name === "bg:external" && e.data.id === running!.data.id).at(-1)!.data;
  expect(done).toMatchObject({ state: "done", settle: true });
  expect(done.result).toMatch(/^Subagent "published" finished after/u);
  rt.h.pi.events.emit("bg:external-consumed", { id: running!.data.id });
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toEqual([]);
  await rt.shutdown();
});

const nothing = { entries: [], continue: false };
const parallel = (...tasks: string[]) => ({ tasks: tasks.map((task) => ({ ...explicit, task })), async: true });

test.each([{ bg: false }, { bg: true }, { realBg: true }, { mode: "rpc" }])("a finished parallel member reaches the next model turn while its siblings run (%o)", async (options) => {
  const rt = await runtime(options);
  await rt.run(parallel("alpha", "bravo", "charlie", "delta"));
  expect(await rt.turnEnd()).toEqual(nothing);
  await rt.finish(0);
  const first = await rt.turnEnd();
  expect(first.continue).toBe(true);
  expect(first.entries).toHaveLength(1);
  expect(first.entries[0]).toMatchObject({ type: "custom_message", customType: "subagent-result", display: true });
  expect(first.entries[0].content).toMatch(/^Subagent "alpha" finished after/u);
  expect(first.entries[0].content).not.toMatch(/bravo|charlie|delta/u);
  expect(first.entries[0].details).toMatchObject({ mode: "parallel", runs: [{ label: "alpha" }] });
  for (let i = 0; i < 503; i++) expect(await rt.turnEnd()).toEqual(nothing);
  for (const index of [1, 2, 3]) await rt.finish(index);
  const rest = await rt.turnEnd();
  expect(rest.entries).toHaveLength(1);
  expect(rest.entries[0].content).toMatch(/^3 subagents \(parallel\) finished: bravo, charlie, delta:/u);
  expect(rest.entries[0].content).not.toContain("alpha");
  expect(await rt.boundary()).toEqual(nothing);
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toEqual([]);
  await rt.shutdown();
});

test("everything ready at one boundary goes out together, after earlier proposals and despite queued input", async () => {
  const rt = await runtime();
  await rt.run({ ...explicit, task: "solo", async: true });
  await rt.run(parallel("left", "right"));
  await rt.finish(0);
  await rt.finish(1);
  rt.state.pending = true;
  const prev = { type: "custom_message", customType: "other", content: "earlier", display: true };
  const r = await rt.turnEnd({ entries: [prev], continue: true });
  expect(r.continue).toBe(true);
  expect(r.entries).toHaveLength(2);
  expect(r.entries[0]).toBe(prev);
  expect(r.entries[1].content).toContain('Subagent "solo" finished');
  expect(r.entries[1].content).toContain('Subagent "left" finished');
  expect(r.entries[1].details.batches).toHaveLength(2);
  // Nothing to add leaves the earlier proposal alone.
  expect(await rt.turnEnd({ entries: [prev], continue: true })).toEqual({ entries: [prev], continue: true });
  await rt.shutdown();
});

test("a failed member is reported at the next turn too", async () => {
  const rt = await runtime();
  await rt.run(parallel("breaks", "works"));
  (rt.children[0] as any).finish("failed", "boom");
  await tick();
  expect((await rt.turnEnd()).entries[0].content).toMatch(/breaks[\s\S]*boom/u);
  await rt.shutdown();
});

test("a chain is one result: finished steps stay with it until it ends", async () => {
  const rt = await runtime();
  await rt.run({ chain: ["step one", "step two"].map((task) => ({ ...explicit, task })), async: true });
  await rt.finish(0);
  await vi.waitFor(() => expect(rt.children).toHaveLength(2));
  expect(await rt.turnEnd()).toEqual(nothing);
  await rt.finish(1);
  const r = await rt.turnEnd();
  expect(r.entries).toHaveLength(1);
  expect(r.entries[0].content).toContain("step one");
  expect(r.entries[0].content).toContain("step two");
  await rt.shutdown();
});

test("a foreground call keeps its results; moved to the background, its finished members are delivered", async () => {
  const rt = await runtime();
  const call = rt.run({ ...parallel("front one", "front two"), async: false });
  await vi.waitFor(() => expect(rt.children).toHaveLength(2));
  await rt.finish(0);
  expect(await rt.turnEnd()).toEqual(nothing);
  await rt.finish(1);
  expect((await call).content[0].text).toContain("front one");
  expect(await rt.turnEnd()).toEqual(nothing);

  normalFocus(rt.ui);
  const moved = rt.run({ ...parallel("moved one", "moved two"), async: false });
  await vi.waitFor(() => expect(rt.children).toHaveLength(4));
  await rt.finish(2);
  await vi.waitFor(() => expect(rt.ui.customs).toHaveLength(1));
  rt.ui.customs[0]!.component.handleInput("\x1b");
  await new Promise<void>((resolve) => setImmediate(resolve));
  rt.ui.press("\x1b[B");
  expect(rt.ui.press("b")).toBe(true);
  expect((await moved).content[0].text).toMatch(/^The user moved this parallel to the background/u);
  const r = await rt.turnEnd();
  expect(r.entries).toHaveLength(1);
  expect(r.entries[0].content).toMatch(/^Subagent "moved one" finished/u);
  await rt.finish(3);
  expect((await rt.turnEnd()).entries[0].content).toMatch(/^Subagent "moved two" finished/u);
  await rt.shutdown();
});

test("an aborted or failed turn, or another session, takes nothing; the result still arrives once", async () => {
  const rt = await runtime();
  await rt.run({ ...explicit, task: "kept", async: true });
  await rt.finish();
  expect(await rt.turnEnd({ outcome: "aborted" })).toEqual(nothing);
  expect(await rt.turnEnd({ outcome: "error" })).toEqual(nothing);
  expect(await rt.turnEnd({}, { ...rt.ctx, signal: AbortSignal.abort() })).toEqual(nothing);
  expect(await rt.turnEnd({}, { ...rt.ctx, sessionManager: { getSessionId: () => "other" } })).toEqual(nothing);
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toHaveLength(1);
  expect(rt.h.messages[0].opts).toEqual({ triggerTurn: false });
  expect(await rt.turnEnd()).toEqual(nothing);
  await rt.shutdown();
});

test("reading a finished member suppresses its delivery; a status check does not", async () => {
  const rt = await runtime();
  const started = await rt.run(parallel("was read", "was checked", "still going"));
  await rt.finish(0);
  await rt.finish(1);
  await rt.run({ action: "result", id: started.details.runs[0].id });
  await rt.run({ action: "status", id: started.details.runs[1].id });
  const r = await rt.turnEnd();
  expect(r.entries[0].content).toMatch(/^Subagent "was checked" finished/u);
  expect(r.entries[0].content).not.toContain("was read");
  await rt.shutdown();
});

test("real bg_wait and turn delivery consume each member once, and the call's own wake omits both", async () => {
  const rt = await runtime({ realBg: true });
  let call = "";
  rt.h.pi.events.on("bg:external", (data: any) => { if (data.id.startsWith("subagent-call:")) call = data.id; });
  const started = await rt.run(parallel("waited first", "delivered first", "last one"));
  const wait = async (id: string) => JSON.stringify(await rt.tools.get("bg_wait").execute("wait", { id }, undefined, undefined, rt.ctx));
  const id = (index: number) => `subagent:${started.details.runs[index].id}`;
  await rt.finish(0);
  expect(await wait(id(0))).toContain('waited first');
  expect(await rt.turnEnd()).toEqual(nothing);
  await rt.finish(1);
  expect((await rt.turnEnd()).entries[0].content).toMatch(/^Subagent "delivered first" finished/u);
  expect(await wait(id(1))).not.toContain("(no output)");
  // The turn's end waits for the unfinished sibling; what it reports is only that one.
  setTimeout(() => void rt.finish(2), 50);
  const end = await rt.boundary();
  expect(end.continue).toBe(true);
  expect(end.entries).toHaveLength(1);
  expect(end.entries[0].content).toContain("last one");
  expect(end.entries[0].content).not.toMatch(/Subagent "(waited|delivered) first"|\d subagents/u);
  expect(await wait(call)).not.toContain("(no output)");
  rt.state.idle = true;
  await rt.settled();
  expect(rt.h.messages).toEqual([]);
  await rt.shutdown();
});

test("in RPC a result due after the last turn still joins the run at its end, without a wait", async () => {
  const rt = await runtime({ mode: "rpc" });
  await rt.run(parallel("just in time", "unfinished"));
  await rt.finish(0);
  const r = await rt.boundary();
  expect(r.continue).toBe(true);
  expect(r.entries[0].content).toMatch(/^Subagent "just in time" finished/u);
  expect(await rt.boundary()).toEqual(nothing);
  await rt.shutdown();
});
