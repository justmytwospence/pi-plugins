// index.ts end to end with a fake pi and a fake herdr (test/core/fake.ts): no socket, no pane.
// Children are a read-only activity source; records come back from the current branch only;
// replies wait for pi to be idle and are delivered once; nothing calls pi after shutdown.
import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ACTIVITY_CHANGED, ACTIVITY_GONE, ACTIVITY_HOST, ACTIVITY_SECTION, type ActivitySection } from "../src/activity.ts";
import { ChildrenActivity } from "../src/children-activity.ts";
import { Children, type ChildRecord } from "../src/core/children.ts";
import piHerdr, { herdrCallReadOnly } from "../src/index.ts";
import { askReadOnlyCall } from "../src/read-only-call.ts";
import { processInboxState } from "../src/inbox.ts";
import { readTranscriptCheckpoint } from "../src/transcript-contract.ts";
import { fakeCall } from "./core/fake.ts";
import { relocatingHerdr } from "./relocation-fixture.ts";


afterEach(() => vi.unstubAllEnvs());

const SESSION = "/sessions/child.jsonl";

/** A herdr with the parent pane and one child pane whose agent state the test sets. */
function herdr() {
  const state = { agent_status: "idle", completion_seq: 1, state_change_seq: 1, interactive_ready: true, agent_session: { kind: "path", value: SESSION }, gone: false };
  const f = fakeCall({
    "pane.get": (p) => ({ result: { pane: { pane_id: p.pane_id, workspace_id: "w1" } } }),
    "agent.list": () => ({ result: { agents: [] } }),
    "tab.create": () => ({ result: { root_pane: { pane_id: "w1:p2" } } }),
    "agent.start": () => ({ result: {} }),
    "agent.get": () => (state.gone ? { error: { code: "not_found", message: "no agent" } } : { result: { agent: { ...state } } }),
    "agent.prompt": () => ({ result: {} }),
    "agent.read": () => ({ result: { read: { text: "typing away" } } }),
    "agent.send_keys": () => ({ result: {} }),
    "pane.close": () => ({ result: {} }),
  });
  return { f, state };
}

/** A fake pi: handlers, a working event bus, recorded entries and messages. */
function fakePi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const listeners = new Map<string, Array<(data: unknown) => void>>();
  const emitted: Array<[string, any]> = [];
  const entries: Array<{ customType: string; data: any }> = [];
  const messages: any[] = [];
  let tool: any;
  const pi = {
    on: (event: string, handler: (event: any, ctx: any) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => undefined;
    },
    events: {
      emit: (channel: string, data: unknown) => {
        emitted.push([channel, data]);
        for (const fn of listeners.get(channel) ?? []) fn(data);
      },
      on: (channel: string, fn: (data: unknown) => void) => {
        listeners.set(channel, [...(listeners.get(channel) ?? []), fn]);
        return () => undefined;
      },
    },
    registerTool: (t: unknown) => void (tool = t),
    appendEntry: (customType: string, data: unknown) => void entries.push({ customType, data }),
    sendMessage: (message: unknown, options: unknown) => void messages.push({ message, options }),
    getActiveTools: () => [],
    setActiveTools: () => undefined,
    getThinkingLevel: () => "medium",
    getSessionName: () => undefined,
  };
  const emit = async (event: string, payload: any, ctx: any) => {
    const results: unknown[] = [];
    for (const h of handlers.get(event) ?? []) results.push(await h(payload, ctx));
    return results;
  };
  return { pi: pi as unknown as ExtensionAPI, emit, emitted, entries, messages, tool: () => tool };
}

function ctxOf(branch: unknown[], idle = true) {
  const customs: Array<{ component: any; close: () => void }> = [];
  const ui = {
    notify: () => undefined,
    custom: (factory: (tui: any, theme: any, kb: unknown, done: (r: unknown) => void) => any) =>
      new Promise<void>((resolve) => {
        const entry = { component: undefined as any, close: () => undefined };
        entry.close = () => {
          entry.component.dispose?.();
          resolve();
        };
        entry.component = factory({ requestRender: () => undefined, terminal: { rows: 30 } }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, undefined, entry.close);
        customs.push(entry);
      }),
  };
  return {
    mode: "tui",
    hasUI: true,
    cwd: "/repo",
    ui,
    customs,
    model: { provider: "p", id: "m" },
    isIdle: () => idle,
    sessionManager: { getBranch: () => branch, getEntries: () => [...branch, ...offBranch] },
  };
}
/** Entries pi would return from getEntries but that are not on the current branch. */
const offBranch: unknown[] = [];

function inHerdr() {
  // The inbox's held messages, seen ids and rates are process-wide (they survive /reload): a test starts clean.
  const state = processInboxState();
  state.held.length = 0;
  state.seen.clear();
  state.rate?.clear();
  vi.stubEnv("HERDR_ENV", "1");
  vi.stubEnv("HERDR_SOCKET_PATH", "/nonexistent/herdr.sock");
  vi.stubEnv("HERDR_PANE_ID", "w1:p1");
  vi.stubEnv("PI_HERDR_PR", "0");
}

test("list, read, wait and crew status only read; the herdr tool says so on the read-only-call contract", () => {
  for (const input of [{ action: "list" }, { action: "read", name: "a" }, { action: "wait", name: "a" }, { action: "crew" }, { action: "crew", op: "status" }, { action: "list", machine: "nuc" }]) expect(herdrCallReadOnly(input)).toBe(true);
  for (const input of [{ action: "send", name: "a" }, { action: "spawn", task: "x" }, { action: "interrupt" }, { action: "close" }, { action: "crew", op: "claim" }, { action: "crew", op: "sync" }, { action: "crew", takeover: true }, {}]) expect(herdrCallReadOnly(input)).toBe(false);
  inHerdr();
  const { f } = herdr();
  const p = fakePi();
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  expect(askReadOnlyCall(p.pi.events, "herdr", { action: "read", name: "a" })).toBe(true);
  expect(askReadOnlyCall(p.pi.events, "herdr", { action: "send", name: "a", message: "x" })).toBe(false);
});

test("custom starts update identity without requiring a user prompt", async () => {
  const p = fakePi();
  piHerdr(p.pi);
  const ctx = ctxOf([]);
  await p.emit("before_agent_start", { messageType: "custom", message: { content: "Child finished" } }, ctx);
  await p.emit("before_agent_start", { messageType: "user", prompt: "Review auth" }, ctx);
  await p.emit("session_shutdown", {}, ctx);
});

test("message_end gives tool calls without a summary an intent, only in a live TUI session", async () => {
  inHerdr();
  const { f } = herdr();
  const p = fakePi();
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  const message = { role: "assistant", content: [{ type: "toolCall", id: "1", name: "subagent", arguments: { task: "Audit it", label: "Audit" } }] };
  const ctx = ctxOf([]);
  expect(await p.emit("message_end", { type: "message_end", message }, ctx)).toEqual([undefined]);
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const [result] = (await p.emit("message_end", { type: "message_end", message }, ctx)) as Array<{ message: any } | undefined>;
  expect(result?.message.content[0]).toMatchObject({ name: "subagent", intent: "Audit" });
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

test("the summary token: cleared as a run starts, set before settling, and a blocked dialog's question", async () => {
  inHerdr();
  const { f } = herdr();
  const p = fakePi();
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  const branch: any[] = [];
  const ctx = { ...ctxOf(branch), modelRegistry: { find: () => ({ id: "haiku" }), hasConfiguredAuth: () => true, complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: "Fixed the parser" }] }) } };
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const summaries = () => f.of("pane.report_metadata").map((l) => l.params.tokens).filter((t) => t && "summary" in t).map((t) => t.summary?.value ?? t.summary);

  branch.push({ type: "message", message: { role: "user", content: "Fix it" } });
  branch.push({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "ask_user_question", arguments: { questions: [{ header: "Fix", question: "Which fix?" }] } }] } });
  await p.emit("agent_start", {}, ctx);
  p.pi.events.emit("herdr:blocked", { active: true, label: "Fix" });
  p.pi.events.emit("herdr:blocked", { active: false });
  branch.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Fixed it.\n\nDetails follow at length." }] } });
  await p.emit("agent_before_settle", { type: "agent_before_settle" }, ctx);
  expect(summaries()).toEqual(["Which fix?", "Fixed the parser"]);

  await p.emit("agent_start", {}, ctx);
  expect(summaries()).toEqual(["Which fix?", "Fixed the parser", null]);
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

test("the wait token: the newest herdr:waiting hold's label while any is held, cleared with the last", async () => {
  inHerdr();
  const { f } = herdr();
  const p = fakePi();
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  const ctx = ctxOf([]);
  // A hold from before the session started is published once it does.
  p.pi.events.emit("herdr:waiting", { active: true, label: "tests", id: "a" });
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const waits = () => f.of("pane.report_metadata").map((l) => l.params.tokens).filter((t) => t && "wait" in t).map((t) => t.wait);
  await until(() => waits().length === 1);
  p.pi.events.emit("herdr:waiting", { active: true, label: "build \u00b7 lint", id: "b" });
  // The same hold with a new label replaces its own.
  p.pi.events.emit("herdr:waiting", { active: true, label: "tests \u00b7 e2e", id: "a" });
  p.pi.events.emit("herdr:waiting", { active: false, id: "a" });
  p.pi.events.emit("herdr:waiting", { active: false, id: "b" });
  await until(() => waits().length === 5);
  expect(waits()).toEqual(["tests", "build \u00b7 lint", "tests \u00b7 e2e", "build \u00b7 lint", null]);
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

test("with pi-recap answering recap:summary, a settled turn's summary token is its recap, with no model call of its own", async () => {
  inHerdr();
  const { f } = herdr();
  const p = fakePi();
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  p.pi.events.on("recap:summary", (e: any) => e.reply(Promise.resolve("Recap from pi-recap")));
  const complete = vi.fn(async () => ({ stopReason: "stop", content: [{ type: "text", text: "own summary" }] }));
  const branch: any[] = [
    { type: "message", message: { role: "user", content: "Fix it" } },
    { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Fixed it.\n\nDetails follow at length." }] } },
  ];
  const ctx = { ...ctxOf(branch), modelRegistry: { find: () => ({ id: "haiku" }), hasConfiguredAuth: () => true, complete } };
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await p.emit("agent_before_settle", { type: "agent_before_settle" }, ctx);
  const summaries = f.of("pane.report_metadata").map((l) => l.params.tokens).filter((t) => t && "summary" in t).map((t) => t.summary?.value ?? t.summary);
  expect(summaries).toEqual(["Recap from pi-recap"]);
  expect(complete).not.toHaveBeenCalled();
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

test("children are a read-only activity source: entries, details without touching the pane, interrupt only while awaited, never close", async () => {
  const { f, state } = herdr();
  const changes: string[] = [];
  const children = new Children({
    call: f.call,
    agent: { kind: "pi", args: () => [], reply: async () => "done" },
    selfPane: "w1:p1",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    persist: (rec) => activity.observe(rec),
    deliver: () => undefined,
    hold: () => undefined,
    pollMs: 60_000,
    readyPollMs: 1,
  });
  let now = 1_000;
  const activity = new ChildrenActivity(children, { changed: () => void changes.push("changed"), now: () => now });
  const section = activity.section;
  expect(section.entries(now)).toEqual([]);
  expect(section.pill?.(now)).toBeUndefined();
  const rec = await children.spawn({ task: "Review the auth module", cwd: "/repo" });
  now += 65_000;
  expect(section.entries(now)).toEqual([expect.objectContaining({ key: rec.name, label: rec.name, status: "running", stats: "turn · 1:05", detail: expect.stringContaining("tab · pane w1:p2 · Review the auth module") })]);
  expect(section.pill?.(now)).toEqual({ label: "1 child" });
  expect(section.canStop?.(rec.name)).toBe(true);
  // x: Escape in its pane, nothing else; the pane is never closed from here.
  section.stop?.(rec.name);
  await new Promise((r) => setTimeout(r, 0));
  expect(f.of("agent.send_keys")).toHaveLength(1);
  expect(f.of("pane.close")).toHaveLength(0);
  // Dismiss does nothing while awaited.
  section.dismiss?.(rec.name);
  expect(section.entries(now)).toHaveLength(1);
  // Details: the record and what read says; no focus, no pane call.
  const customs: any[] = [];
  const ui = {
    custom: (factory: any) =>
      new Promise<void>((resolve) => {
        const c = factory({ requestRender: () => undefined, terminal: { rows: 30 } }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, undefined, () => resolve());
        customs.push(c);
      }),
  };
  const opened = section.open(rec.name, ui);
  await new Promise((r) => setTimeout(r, 5));
  const text = customs[0].render(80).join("\n");
  expect(text).toContain(`herdr child ${rec.name} · read-only`);
  expect(text).toContain("Review the auth module");
  expect(text).toContain("reply pending");
  expect(customs[0][Symbol.for("pi-plugins.input-context.v1")]()).toBe("viewer");
  expect(f.log.map((c) => c.method).filter((m) => /focus|close/u.test(m))).toEqual([]);
  customs[0].handleInput("\x1b");
  await opened;
  // The turn ends: the row is done, and can be dismissed; stop no longer applies.
  state.completion_seq = 2;
  await children.tick();
  now += 1_000;
  expect(section.entries(now)[0]).toMatchObject({ status: "done", stats: "replied · 0:01 ago" });
  expect(section.canStop?.(rec.name)).toBe(false);
  expect(section.pill?.(now)).toBeUndefined();
  section.dismiss?.(rec.name);
  expect(section.entries(now)).toEqual([]);
  expect(changes.length).toBeGreaterThan(0);
  // Hosts are tracked by id.
  section.setHosted?.(true, "subagents");
  section.setHosted?.(true, "bg");
  section.setHosted?.(false, "bg");
  expect(activity.hosted).toBe(true);
  section.setHosted?.(false, "subagents");
  expect(activity.hosted).toBe(false);
});

test("the section is offered at a TUI session start and on activity:host, withdrawn at shutdown; records come from the branch only", async () => {
  inHerdr();
  const { f, state } = herdr();
  const p = fakePi();
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  const onBranch: ChildRecord = { name: "kept", paneId: "w1:p2", where: "tab", cwd: "/repo", task: "keep going", createdAt: 1, awaiting: false };
  const abandoned: ChildRecord = { name: "lost", paneId: "w1:p9", where: "tab", cwd: "/repo", task: "another history", createdAt: 1, awaiting: true, baseline: { completionSeq: 1 } };
  offBranch.push({ type: "custom", customType: "pi-herdr:child", data: abandoned });
  const ctx = ctxOf([{ type: "custom", customType: "pi-herdr:child", data: onBranch }]);
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const offered = p.emitted.filter(([c]) => c === ACTIVITY_SECTION).map(([, d]) => d.section as ActivitySection);
  expect(offered.map((s) => s.id)).toEqual(["herdr"]);
  expect(offered[0]?.entries(Date.now()).map((e) => e.key)).toEqual(["kept"]);
  // No hold for the abandoned branch's awaited child: it is not this conversation's.
  expect(p.emitted.filter(([c]) => c === "herdr:background")).toEqual([]);
  p.pi.events.emit(ACTIVITY_HOST, { host: "subagents", priority: 20 });
  expect(p.emitted.filter(([c]) => c === ACTIVITY_SECTION)).toHaveLength(2);
  // The tool's list shows only the branch's child.
  expect(await p.tool().execute("t", { action: "list" }, undefined, undefined, ctx)).toMatchObject({ content: [{ text: expect.stringContaining("kept") }] });
  expect(JSON.stringify(await p.tool().execute("t", { action: "list" }, undefined, undefined, ctx))).not.toContain("lost");
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
  expect(p.emitted.some(([c, d]) => c === ACTIVITY_GONE && d.id === "herdr")).toBe(true);
  void state;
  offBranch.length = 0;
});

test("a reply waits for pi to be idle, is delivered once per awaited turn, and nothing reaches pi after shutdown", async () => {
  inHerdr();
  const { f, state } = herdr();
  const p = fakePi();
  // A fast poll, so the restored record's turn is found without waiting for the real 2 s loop.
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 5 });
  // The child's session file: a reply for the restored record.
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const file = path.join(mkdtempSync(path.join(tmpdir(), "herdr-child-")), "child.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Finished: all green." }] } })}\n`);
  state.agent_session = { kind: "path", value: file };
  const awaited: ChildRecord = { name: "worker", paneId: "w1:p2", where: "tab", cwd: "/repo", task: "run it", createdAt: 1, awaiting: true, baseline: { completionSeq: 1, stateSeq: 1 }, session: file };
  let idle = false;
  const ctx = { ...ctxOf([{ type: "custom", customType: "pi-herdr:child", data: awaited }]), isIdle: () => idle };
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  expect(p.emitted.filter(([c, d]) => c === "herdr:background" && d.active)).toHaveLength(1);
  expect(p.emitted.some(([c]) => c === ACTIVITY_CHANGED)).toBe(true);
  // The turn completes while pi is busy: the poll finds it, saves the record, and owes the reply.
  state.completion_seq = 2;
  await until(() => p.entries.some((e) => e.data?.name === "worker" && e.data.awaiting === false));
  expect(p.messages).toHaveLength(0);
  expect(p.emitted.filter(([c, d]) => c === "herdr:background" && !d.active)).toHaveLength(1);
  // Idle: the owed reply goes out once; a settle later does not repeat it.
  idle = true;
  await p.emit("agent_settled", { type: "agent_settled" }, ctx);
  expect(p.messages).toHaveLength(1);
  expect(p.messages[0].message.content).toContain("Finished: all green.");
  expect(p.messages[0].options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
  await p.emit("agent_settled", { type: "agent_settled" }, ctx);
  expect(p.messages).toHaveLength(1);
  // The same awaited turn restored with this branch's durable receipt is not delivered twice.
  const stillAwaiting = { type: "custom", customType: "pi-herdr:child", data: awaited };
  const restoredBranch = [stillAwaiting, ...p.entries.filter((e) => e.customType === "pi-herdr:delivered").map((e) => ({ type: "custom", ...e }))];
  expect(restoredBranch).toHaveLength(2);
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
  await p.emit("session_start", { type: "session_start", reason: "reload" }, { ...ctx, sessionManager: { getBranch: () => restoredBranch, getEntries: () => restoredBranch } });
  await until(() => p.emitted.filter(([c, d]) => c === "herdr:background" && !d.active).length >= 2);
  await p.emit("agent_settled", { type: "agent_settled" }, ctx);
  expect(p.messages).toHaveLength(1);
  // After shutdown pi is stale: a late poll or settle calls nothing (an unhandled rejection would fail this test).
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
  const stale = () => {
    throw new Error("This extension ctx is stale");
  };
  p.pi.appendEntry = stale as never;
  p.pi.sendMessage = stale as never;
  p.pi.events.emit = stale as never;
  await p.emit("agent_settled", { type: "agent_settled" }, ctx);
  await new Promise((r) => setTimeout(r, 30));
  expect(p.messages).toHaveLength(1);
});

async function until(check: () => boolean, ms = 2_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("the inbox: advertised, envelopes delivered without the editor, acked, held behind a dialog", async () => {
  inHerdr();
  const { encodeEnvelope } = await import("../src/inbox.ts");
  const { f } = herdr();
  const p = fakePi();
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  let listener: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let editor = "my draft";
  let idle = true;
  const base = ctxOf([]);
  const notes: string[] = [];
  const ctx = {
    ...base,
    isIdle: () => idle,
    ui: {
      ...base.ui,
      notify: (m: string) => void notes.push(m),
      getEditorText: () => editor,
      setEditorText: (t: string) => void (editor = t),
      onTerminalInput: (fn: typeof listener) => { listener = fn; return () => void (listener = undefined); },
    },
  };
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const tokenReports = () => f.of("pane.report_metadata").filter((l) => l.params.tokens);
  expect(tokenReports().find((l) => l.params.tokens.inbox)?.params).toMatchObject({ source: "pi-herdr-inbox", tokens: { inbox: `v1:${process.pid}` } });
  const env = (id: string, delivery: "steer" | "queue" = "steer") => ({ v: 1 as const, id, from: { pane: "w9:p1", name: "lead" }, text: `do ${id}`, delivery });

  expect(listener!(encodeEnvelope(env("aaa")))).toEqual({ consume: true });
  expect(editor).toBe("my draft");
  expect(p.messages.at(-1)).toMatchObject({ message: { customType: "herdr-message", display: true }, options: { triggerTurn: true } });
  expect(p.messages.at(-1).message.content).toContain('pi agent "lead"');
  await new Promise((r) => setTimeout(r, 0));
  expect(tokenReports().some((l) => l.params.source === "pi-herdr-inbox-ack" && l.params.tokens["ack-aaa"] === "started")).toBe(true);

  idle = false;
  listener!(encodeEnvelope(env("bbb", "queue")));
  expect(p.messages.at(-1).options).toEqual({ triggerTurn: true, deliverAs: "followUp" });

  idle = true;
  p.pi.events.emit("herdr:blocked", { active: true, label: "Allow?" });
  const before = p.messages.length;
  listener!(encodeEnvelope(env("ccc")));
  expect(p.messages.length).toBe(before);
  expect(notes.some((n) => n.includes("held until the dialog closes"))).toBe(true);
  p.pi.events.emit("herdr:blocked", { active: false });
  expect(p.messages.length).toBe(before + 1);
  expect(p.messages.at(-1).message.content).toContain("do ccc");

  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  expect(listener).toBeUndefined();
  expect(tokenReports().some((l) => l.params.source === "pi-herdr-inbox" && l.params.tokens.inbox === null)).toBe(true);
});

test("a message held behind a dialog survives /reload; the draft guard submits without the editor", async () => {
  inHerdr();
  const { encodeEnvelope } = await import("../src/inbox.ts");
  const { f } = herdr();
  const start = async () => {
    const p = fakePi();
    const submitted: unknown[] = [];
    (p.pi as any).sendUserMessage = (text: string, options: unknown) => void submitted.push([text, options]);
    piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
    let listener: ((data: string) => { consume?: boolean } | undefined) | undefined;
    const state = { editor: "", idle: true };
    const base = ctxOf([]);
    const ctx = {
      ...base,
      isIdle: () => state.idle,
      ui: {
        ...base.ui,
        getEditorText: () => state.editor,
        setEditorText: (t: string) => void (state.editor = t),
        onTerminalInput: (fn: typeof listener) => { listener = fn; return () => void (listener = undefined); },
      },
    };
    await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    return { p, ctx, state, submitted, input: (d: string) => listener!(d) };
  };
  const one = await start();
  one.p.pi.events.emit("herdr:blocked", { active: true, label: "Allow?" });
  one.input(encodeEnvelope({ v: 1, id: "reload1", from: { pane: "w9:p1" }, text: "survive", delivery: "steer" }));
  expect(one.p.messages).toEqual([]);
  await one.p.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, one.ctx);

  const two = await start();
  expect(two.p.messages.map((m) => m.message.content).join()).toContain("survive");

  // Exercise expiry of the trusted-input window without waiting on wall time.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    two.state.editor = "my draft";
    vi.setSystemTime(Date.now() + 3_050);
    expect(two.input("\x1b[200~from a script\x1b[201~")).toBeUndefined();
    two.state.editor = "my draftfrom a script";
    expect(two.input("\r")).toEqual({ consume: true });
    expect(two.submitted).toEqual([["from a script", undefined]]);
    expect(two.state.editor).toBe("my draft");
  } finally {
    vi.useRealTimers();
    await two.p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, two.ctx);
  }
}, 10_000);

/** A herdr with the parent pane and named agents whose state the test sets. */
function agentsHerdr(agents: Record<string, Record<string, unknown>>) {
  const byTarget = (target: string) => Object.values(agents).find((a) => a.name === target || a.pane_id === target);
  const f = fakeCall({
    "pane.get": (p) => ({ result: { pane: { pane_id: p.pane_id, workspace_id: "w1", tokens: {} } } }),
    "agent.list": () => ({ result: { agents: Object.values(agents) } }),
    "agent.get": (p) => {
      const a = byTarget(p.target);
      return a ? { result: { agent: { ...a } } } : { error: { code: "agent_not_found", message: "no" } };
    },
    "agent.prompt": () => ({ result: {} }),
    "agent.read": () => ({ result: { read: { text: "the agent's screen" } } }),
  });
  return { f, agents };
}
const peerAgent = (name: string, pane: string, over: Record<string, unknown> = {}) => ({ name, pane_id: pane, agent: "codex", agent_status: "idle", cwd: "/repo", completion_seq: 1, state_change_seq: 1, ...over });
const textOf = (r: any) => r.content[0].text as string;

test("await_reply tracks any agent: its reply is a message, bg_wait can take it instead, and it is outside work for pi-bg", async () => {
  inHerdr();
  const w = agentsHerdr({ other: peerAgent("other", "w7:p1") });
  const p = fakePi();
  piHerdr(p.pi, { call: w.f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 5 });
  let idle = false;
  const ctx = { ...ctxOf([]), isIdle: () => idle };
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const external = (state?: string) => p.emitted.filter(([c, d]) => c === "bg:external" && (!state || d.state === state)).map(([, d]) => d);

  const sent = textOf(await p.tool().execute("t", { action: "send", name: "other", message: "Review the diff", await_reply: true }, undefined, undefined, ctx));
  expect(sent).toContain("Typed into other's terminal");
  expect(sent).toContain("bg_wait herdr:other");
  expect(w.f.of("agent.prompt")[0]!.params).toMatchObject({ target: "w7:p1", text: "Review the diff" });
  expect(external("running")).toEqual([expect.objectContaining({ id: "herdr:other", label: "agent other" })]);
  expect(p.emitted.some(([c, d]) => c === "herdr:background" && d.active && d.label === "agent other")).toBe(true);
  // Its turn runs and ends while pi is busy: the poll finds it and the reply is outside work, done.
  w.agents.other!.agent_status = "working";
  await new Promise((r) => setTimeout(r, 30));
  w.agents.other!.agent_status = "idle";
  w.agents.other!.completion_seq = 2;
  await until(() => external("done").length === 1);
  expect(external("done")[0]).toMatchObject({ id: "herdr:other", result: expect.stringContaining("the agent's screen") });
  expect(external("done")[0]!.result).toContain('Agent "other" (pane w7:p1)');
  expect(p.messages).toHaveLength(0);
  // A bg_wait took it: it is not also delivered as a message, however often pi settles.
  p.pi.events.emit("bg:external-consumed", { id: "herdr:other" });
  idle = true;
  await p.emit("agent_settled", { type: "agent_settled" }, ctx);
  expect(p.messages).toHaveLength(0);
  expect(p.entries.some((e) => e.customType === "pi-herdr:delivered")).toBe(true);
  // The peer is retired: nothing is awaited, and a settle later still owes nothing.
  expect(textOf(await p.tool().execute("t", { action: "list" }, undefined, undefined, ctx))).not.toContain("Children, and agents");
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

test("pane-addressed sends display canonical names while retaining canonical wait routing", async () => {
  inHerdr();
  const w = agentsHerdr({ other: peerAgent("canonical-name", "w7:p1", { title: "Not the identity" }) });
  const p = fakePi();
  piHerdr(p.pi, { call: w.f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  const ctx = ctxOf([]);
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const sent = textOf(await p.tool().execute("t", { action: "send", name: "w7:p1", message: "Review", await_reply: true }, undefined, undefined, ctx));
  expect(sent).toContain("Typed into canonical-name's terminal");
  expect(sent).toContain("bg_wait herdr:canonical-name");
  expect(sent).not.toContain("Typed into w7:p1");
  expect(sent).not.toContain("Not the identity");
  expect(w.f.of("agent.prompt")[0]!.params).toMatchObject({ target: "w7:p1", text: "Review" });
  w.agents.other!.agent_status = "working";
  await expect(p.tool().execute("again", { action: "send", name: "canonical-name", message: "More" }, undefined, undefined, ctx)).rejects.toThrow("canonical-name (routing handle: canonical-name) is working");
  expect(w.f.of("agent.prompt")).toHaveLength(1);
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

test("an awaited reply nobody consumed is delivered once as a message when pi is idle", async () => {
  inHerdr();
  const w = agentsHerdr({ other: peerAgent("other", "w7:p1") });
  const p = fakePi();
  piHerdr(p.pi, { call: w.f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 5 });
  const ctx = { ...ctxOf([]), isIdle: () => true };
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const launch = await p.tool().execute("t", { action: "send", name: "other", message: "go", await_reply: true }, undefined, undefined, ctx);
  expect(readTranscriptCheckpoint(launch.details)).toBeUndefined();
  const status = await p.tool().execute("t", { action: "list" }, undefined, undefined, ctx);
  expect(readTranscriptCheckpoint(status.details)).toBeUndefined();
  // The waiting tool refuses an awaited agent: its reply comes on its own.
  await expect(p.tool().execute("t", { action: "wait", name: "other" }, undefined, undefined, ctx)).rejects.toThrow("bg_wait herdr:other");
  await expect(p.tool().execute("t", { action: "interrupt", name: "other" }, undefined, undefined, ctx)).rejects.toThrow("only on this session's children");
  w.agents.other!.agent_status = "working";
  await new Promise((r) => setTimeout(r, 30));
  w.agents.other!.agent_status = "idle";
  w.agents.other!.completion_seq = 2;
  await until(() => p.messages.length === 1);
  expect(p.messages[0].message.customType).toBe("herdr-child");
  expect(p.messages[0].message.content).toContain("a screen read");
  const persisted = JSON.parse(JSON.stringify(p.messages[0].message));
  expect(persisted.details).toMatchObject({ name: "other", paneId: "w7:p1", turnKey: expect.any(String) });
  expect(readTranscriptCheckpoint(persisted.details)).toEqual({ id: persisted.details.turnKey, kind: "report" });
  expect(readTranscriptCheckpoint({ name: "other", paneId: "w7:p1", turnKey: persisted.details.turnKey })).toBeUndefined();
  expect(readTranscriptCheckpoint(launch.details)).toBeUndefined();
  expect(readTranscriptCheckpoint(status.details)).toBeUndefined();
  await new Promise((r) => setTimeout(r, 30));
  expect(p.messages).toHaveLength(1);
  // A consume after the message is a no-op.
  p.pi.events.emit("bg:external-consumed", { id: "herdr:other" });
  expect(p.messages).toHaveLength(1);
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

test("await_reply refuses a working agent without a delivery, discards a failed adoption, and ends outside work at shutdown", async () => {
  inHerdr();
  const w = agentsHerdr({ busy: peerAgent("busy", "w7:p1", { agent_status: "working" }), me: peerAgent("me", "w1:p1") });
  const p = fakePi();
  piHerdr(p.pi, { call: w.f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  const ctx = ctxOf([]);
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await expect(p.tool().execute("t", { action: "send", name: "busy", message: "x", await_reply: true }, undefined, undefined, ctx)).rejects.toThrow("delivery=steer");
  await expect(p.tool().execute("t", { action: "send", name: "me", message: "x", await_reply: true }, undefined, undefined, ctx)).rejects.toThrow("own pane");
  expect(w.f.of("agent.prompt")).toEqual([]);
  expect(textOf(await p.tool().execute("t", { action: "list" }, undefined, undefined, ctx))).not.toContain("Children, and agents");
  await p.tool().execute("t", { action: "send", name: "busy", message: "x", await_reply: true, delivery: "steer" }, undefined, undefined, ctx);
  const list = textOf(await p.tool().execute("t", { action: "list" }, undefined, undefined, ctx));
  expect(list).toContain("busy  codex working  [awaited]  [pane: w7:p1]");
  expect(list).toContain("peer");
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  expect(p.emitted.filter(([c, d]) => c === "bg:external" && d.state === "failed").map(([, d]) => d.id)).toEqual(["herdr:busy"]);
});

test("broadcast: one result line per agent, nothing sent when a busy one has no delivery, and a directory selects", async () => {
  inHerdr();
  const w = agentsHerdr({
    a: peerAgent("a", "w7:p1", { cwd: "/repo/one" }),
    b: peerAgent("b", "w8:p1", { cwd: "/repo/two", agent_status: "working" }),
    c: peerAgent("c", "w9:p1", { cwd: "/elsewhere" }),
    me: peerAgent("me", "w1:p1", { cwd: "/repo" }),
  });
  const p = fakePi();
  piHerdr(p.pi, { call: w.f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  const ctx = ctxOf([]);
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const send = (params: Record<string, unknown>) => p.tool().execute("t", { action: "send", message: "heads up", ...params }, undefined, undefined, ctx);
  await expect(send({ cwd_prefix: "/repo" })).rejects.toThrow("Nothing was sent: b is working");
  expect(w.f.of("agent.prompt")).toEqual([]);
  const out = textOf(await send({ cwd_prefix: "/repo", delivery: "steer" }));
  expect(w.f.of("agent.prompt").map((l) => l.params.target).sort()).toEqual(["w7:p1", "w8:p1"]);
  expect(out).toContain("a: Typed into a's terminal");
  expect(out).toContain("b: Typed into b's terminal");
  expect(out).not.toContain("c:");
  expect(out).toContain("Its reply is not sent back");
  // Named: a missing one and a failing one are lines, not errors; await_reply tracks each that took it.
  w.f.log.length = 0;
  const named = textOf(await send({ names: ["a", "ghost"], delivery: "steer", await_reply: true }));
  expect(named).toContain("ghost: not sent: no such agent");
  expect(named).toContain("Replies arrive as messages");
  expect(textOf(await p.tool().execute("t", { action: "list" }, undefined, undefined, ctx))).toContain("[awaited]");
  await expect(send({ names: ["a"], name: "b" })).rejects.toThrow("not both");
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

/** A started pi-herdr with a terminal-input listener and an editor the test types into. */
async function inboxPi(env: Record<string, string> = {}) {
  inHerdr();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const { f } = herdr();
  const p = fakePi();
  piHerdr(p.pi, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  let listener: ((data: string) => { consume?: boolean } | undefined) | undefined;
  const state = { editor: "", idle: true };
  const notes: string[] = [];
  const base = ctxOf([]);
  const ctx = {
    ...base,
    isIdle: () => state.idle,
    ui: {
      ...base.ui,
      notify: (m: string) => void notes.push(m),
      getEditorText: () => state.editor,
      setEditorText: (t: string) => void (state.editor = t),
      onTerminalInput: (fn: typeof listener) => { listener = fn; return () => void (listener = undefined); },
    },
  };
  await p.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const tokens = (source: string) => f.of("pane.report_metadata").filter((l) => l.params.source === source && l.params.tokens).flatMap((l) => Object.entries(l.params.tokens as Record<string, unknown>).map(([k, v]) => [k, (v as any)?.value ?? v] as const));
  return { p, f, ctx, state, notes, tokens, input: (d: string) => listener!(d) };
}
const envelope = async (id: string, delivery: "steer" | "queue" = "steer") => (await import("../src/inbox.ts")).encodeEnvelope({ v: 1, id, from: { pane: "w9:p1", name: "lead", host: "mac" }, text: `do ${id}`, delivery });

test("presence: a message waits while the user types, is acknowledged held:typing, and follows their turn once they submit", async () => {
  vi.useFakeTimers();
  try {
    const t = await inboxPi();
    t.state.editor = "my draft";
    t.input("x");
    t.state.editor = "my draftx";
    expect(t.input(await envelope("aaa"))).toEqual({ consume: true });
    expect(t.p.messages).toEqual([]);
    expect(t.notes.some((n) => n.includes("waiting until you submit or stop typing"))).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.tokens("pi-herdr-inbox-ack")).toContainEqual(["ack-aaa", "held:typing"]);
    expect(t.tokens("pi-herdr-inbox")).toContainEqual(["typing", "1"]);
    // Still typing a second later: still held.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.p.messages).toEqual([]);
    // The user submits; the turn starts (pi is busy now), and the message follows it.
    t.input("\r");
    t.state.editor = "";
    t.state.idle = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.p.messages).toHaveLength(1);
    expect(t.p.messages[0].options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(readTranscriptCheckpoint(t.p.messages[0].message.details)).toBeUndefined();
    // The typing token ends with the burst.
    await vi.advanceTimersByTimeAsync(16_000);
    expect(t.tokens("pi-herdr-inbox")).toContainEqual(["typing", null]);
    await t.p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, t.ctx);
  } finally {
    vi.useRealTimers();
  }
});

test("presence: deleting the draft, or leaving it alone for 15 seconds, releases a held message to an idle session", async () => {
  vi.useFakeTimers();
  try {
    const t = await inboxPi();
    t.state.editor = "d";
    t.input("d");
    t.input(await envelope("bbb"));
    expect(t.p.messages).toEqual([]);
    t.input("\x7f");
    t.state.editor = "";
    await vi.advanceTimersByTimeAsync(400);
    expect(t.p.messages).toHaveLength(1);
    expect(t.p.messages[0].options).toEqual({ triggerTurn: true });
    // A draft left alone: not typing any more.
    t.state.editor = "draft";
    t.input("t");
    t.input(await envelope("ccc"));
    expect(t.p.messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(t.p.messages).toHaveLength(2);
    expect(t.state.editor).toBe("draft");
    await t.p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, t.ctx);
  } finally {
    vi.useRealTimers();
  }
});

test("rate guard: a sender past its limit is deferred to the user's next prompt, and the user's input starts the count over", async () => {
  const t = await inboxPi({ PI_HERDR_INBOX_RATE: "2/600" });
  t.input(await envelope("r1"));
  t.input(await envelope("r2"));
  expect(t.p.messages).toHaveLength(2);
  t.input(await envelope("r3"));
  // Deferred: it starts no turn, and rides along with the user's next prompt.
  expect(t.p.messages).toHaveLength(3);
  expect(t.p.messages[2].options).toEqual({ deliverAs: "nextTurn" });
  expect(t.notes.some((n) => n.includes("2 messages without an answer from you"))).toBe(true);
  await new Promise((r) => setTimeout(r, 5));
  expect(t.tokens("pi-herdr-inbox-ack")).toContainEqual(["ack-r3", "deferred:rate"]);
  // The agent's own sendUserMessage is not the user; an interactive prompt is.
  await t.p.emit("input", { type: "input", text: "continue", source: "extension" }, t.ctx);
  t.input(await envelope("r4"));
  expect(t.p.messages[3].options).toEqual({ deliverAs: "nextTurn" });
  await t.p.emit("input", { type: "input", text: "thanks", source: "interactive" }, t.ctx);
  t.input(await envelope("r5"));
  expect(t.p.messages[4].options).toEqual({ triggerTurn: true });
  await t.p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, t.ctx);
});

test("an awaited peer is a read-only row marked peer: never stoppable, counted apart in the pill, gone once replied", async () => {
  const { f, state } = herdr();
  const children = new Children({
    call: f.call,
    agent: { kind: "pi", args: () => [], reply: async () => "done" },
    selfPane: "w1:p1",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    persist: (rec) => activity.observe(rec),
    deliver: () => undefined,
    hold: () => undefined,
    pollMs: 60_000,
    readyPollMs: 1,
  });
  let now = 1_000;
  const activity = new ChildrenActivity(children, { changed: () => undefined, now: () => now });
  const section = activity.section;
  const rec = children.adopt({ name: "lead", paneId: "w5:p1", machine: "NUC", cwd: "/work", task: "Review it" });
  (children as any).deps.callFor = () => f.call;
  await children.send(rec.name, "Review it", "steer");
  expect(section.entries(now)).toEqual([expect.objectContaining({ key: "NUC/lead", status: "running", detail: expect.stringContaining("peer on NUC · pane w5:p1 · Review it") })]);
  expect(section.entries(now)[0]).not.toHaveProperty("stopToken");
  expect(section.canStop?.("NUC/lead")).toBe(false);
  section.stop?.("NUC/lead");
  await new Promise((r) => setTimeout(r, 0));
  expect(f.of("agent.send_keys")).toEqual([]);
  expect(section.pill?.(now)).toEqual({ label: "1 awaited" });
  const child = await children.spawn({ task: "Build it", name: "builder", cwd: "/repo" });
  expect(section.pill?.(now)).toEqual({ label: "1 child · 1 awaited" });
  void child;
  void state;
});

test("a live pane move preserves inbox, draft, holds and metadata without replacing the session", async () => {
  inHerdr();
  vi.useFakeTimers();
  const x = relocatingHerdr();
  const p = fakePi();
  const base = ctxOf([]);
  let input!: (data: string) => unknown;
  const stopInput = vi.fn();
  let editor = "original draft";
  const ui = {
    ...base.ui, getEditorText: () => editor,
    setEditorText: vi.fn((value: string) => { editor = value; }),
    onTerminalInput: vi.fn((fn: (data: string) => unknown) => { input = fn; return stopInput; }),
  };
  const ctx = { ...base, ui };
  piHerdr(p.pi, { call: x.f.call, subscribeLocation: x.subscribe, exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  try {
    await p.emit("session_start", {}, ctx);
    await p.emit("before_agent_start", { messageType: "custom", systemPromptOptions: { sections: {} } }, ctx);
    p.pi.events.emit("herdr:background", { active: true, id: "still-working", label: "tests" });
    p.pi.events.emit("herdr:waiting", { active: true, id: "wait", label: "tests" });
    p.pi.events.emit("herdr:token", { key: "notebook", value: "busy" });
    p.pi.events.emit("herdr:blocked", { active: true, label: "Which checkout?" });
    input("d");
    input(await envelope("relocationbefore"));
    await vi.advanceTimersByTimeAsync(0);
    const held = processInboxState().held;
    expect(held).toHaveLength(1);
    const firstReports = x.f.log.length;
    x.move("destination-pane", "destination-space");
    await vi.advanceTimersByTimeAsync(0);
    expect(process.env.HERDR_PANE_ID).toBe("w1:p1");
    expect(ui.onTerminalInput).toHaveBeenCalledTimes(1);
    expect(stopInput).not.toHaveBeenCalled();
    expect(ui.setEditorText).not.toHaveBeenCalled();
    expect(editor).toBe("original draft");
    expect(processInboxState().held).toBe(held);
    expect(p.emitted.filter(([kind]) => kind === ACTIVITY_GONE)).toEqual([]);
    expect(x.tokens).toMatchObject({ inbox: expect.stringContaining("v1:"), typing: "1", notebook: "busy", wait: "tests" });
    expect(x.tokens.bg).toBeTruthy();
    expect(x.tokens.summary).toBeTruthy();
    input(await envelope("relocationafter"));
    expect(held).toHaveLength(2);
    p.pi.events.emit("herdr:blocked", { active: false });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(p.messages.filter((m) => m.message.customType === "herdr-message")).toHaveLength(2);
    expect(held).toHaveLength(0);
    await p.emit("model_select", { model: { id: "new-model" } }, ctx);
    await vi.advanceTimersByTimeAsync(0);
    const afterMove = x.f.log.slice(firstReports).filter((e) => e.method === "pane.report_metadata");
    expect(afterMove.length).toBeGreaterThan(0);
    expect(afterMove.every((e) => e.params.pane_id === "destination-pane")).toBe(true);
    expect(afterMove.some((e) => Object.keys(e.params.tokens ?? {}).some((k) => k.startsWith("ack-")))).toBe(true);
    expect(x.f.of("agent.start")).toEqual([]);
    await expect(p.tool().execute("self", { action: "send", name: "self", message: "no", await_reply: true }, undefined, undefined, ctx)).rejects.toThrow("own pane");
    const listed = await p.tool().execute("list", { action: "list" }, undefined, undefined, ctx);
    expect(listed.content[0].text).toContain("destination-pane");
    expect(listed.content[0].text).toContain("this session");
    await p.emit("session_shutdown", {}, ctx);
    expect(stopInput).toHaveBeenCalledTimes(1);
    expect(x.state.closedSubscriptions).toBe(1);
    expect(x.tokens).toEqual({});
    const ended = x.f.log.length;
    x.move("unobserved-after-shutdown", "third-space");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(x.f.log).toHaveLength(ended);
  } finally {
    await p.emit("session_shutdown", {}, ctx);
    vi.useRealTimers();
  }
});

test.each(["tab", "split"] as const)("after an unobserved move a requested %s child uses canonical placement and preamble", async (where) => {
  inHerdr();
  const x = relocatingHerdr({
    "agent.get": (params) => ({ result: { agent: { pane_id: params.target, agent_status: "idle", interactive_ready: true, state_change_seq: 1 } } }),
    "agent.start": () => ({ result: {} }),
    "agent.prompt": () => ({ result: {} }),
  });
  const p = fakePi();
  const ctx = ctxOf([]);
  piHerdr(p.pi, { call: x.f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  try {
    await p.emit("session_start", {}, ctx);
    x.move("new-source", "new-space", false);
    expect(x.f.of("agent.start")).toEqual([]);
    await p.tool().execute("spawn", { action: "spawn", name: "builder", task: "Build it", where }, undefined, undefined, ctx);
    expect(x.f.of("agent.start")).toHaveLength(1);
    if (where === "tab") expect(x.f.of("tab.create").at(-1)?.params.workspace_id).toBe("new-space");
    else expect(x.f.of("pane.split").at(-1)?.params).toMatchObject({ target_pane_id: "new-source", direction: "right" });
    expect(x.f.of("agent.prompt").at(-1)?.params.text).toContain("herdr pane new-source");
  } finally {
    await p.emit("session_shutdown", {}, ctx);
  }
});

test.each(["caller", "inbox"])("shutdown during startup's %s publication cannot resurrect timers or the runtime", async (stage) => {
  inHerdr();
  vi.useFakeTimers();
  const x = relocatingHerdr();
  const p = fakePi();
  const stop = vi.fn();
  const base = ctxOf([]);
  const ctx = { ...base, ui: { ...base.ui, getEditorText: () => "", onTerminalInput: () => stop } };
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const paused = new Promise<void>((resolve) => { release = resolve; });
  let intercepted = false;
  const call: typeof x.f.call = async (method, params, timeout) => {
    const reply = await x.f.call(method, params, timeout);
    if (!intercepted && (stage === "caller" ? method === "pane.current" : method === "pane.report_metadata" && params.source === "pi-herdr-inbox" && (params.tokens as { inbox?: unknown } | undefined)?.inbox)) {
      intercepted = true;
      entered();
      await paused;
    }
    return reply;
  };
  piHerdr(p.pi, { call, subscribeLocation: x.subscribe, exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  try {
    const starting = p.emit("session_start", {}, ctx);
    await reached;
    const shuttingDown = p.emit("session_shutdown", {}, ctx);
    release();
    await Promise.all([starting, shuttingDown]);
    expect(p.emitted.filter(([channel]) => channel === "herdr:ready")).toEqual([]);
    expect(x.state.closedSubscriptions).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    const count = x.f.log.length;
    x.move("late-pane", "late-space");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(x.f.log).toHaveLength(count);
    expect(stop).toHaveBeenCalledTimes(stage === "inbox" ? 1 : 0);
  } finally {
    release();
    await p.emit("session_shutdown", {}, ctx);
    vi.useRealTimers();
  }
});

test("/children is a registered command with a web view in herdr, and nothing outside it", async () => {
  vi.stubEnv("HERDR_ENV", "");
  const outside = fakePi();
  const absent = vi.fn();
  piHerdr({ ...(outside.pi as object), registerCommand: absent } as unknown as ExtensionAPI);
  expect(absent).not.toHaveBeenCalled();

  inHerdr();
  const { f } = herdr();
  const p = fakePi();
  const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<unknown> }>();
  piHerdr({ ...(p.pi as object), registerCommand: (name: string, command: never) => void commands.set(name, command) } as unknown as ExtensionAPI, { call: f.call, exec: async () => ({ code: 0, stdout: "", stderr: "" }), pollMs: 60_000 });
  expect([...commands.keys()]).toContain("children");
  const probe: { accept?: boolean } & Record<string, unknown> = { version: 1, name: "children", args: "", probe: true };
  p.pi.events.emit("pifi.web-command.v1", probe);
  expect(probe.accept).toBe(true);
  const notes: string[] = [];
  const ctx = ctxOf([]);
  ctx.ui.notify = ((message: string) => void notes.push(message)) as never;
  await p.emit("session_start", {}, ctx);
  await commands.get("children")!.handler("", ctx);
  await commands.get("children")!.handler("nobody", ctx);
  expect(notes).toEqual(expect.arrayContaining(["No herdr children in this session.", "No herdr child named nobody."]));
  expect(ctx.customs).toEqual([]);
  await p.emit("session_shutdown", {}, ctx);
});
