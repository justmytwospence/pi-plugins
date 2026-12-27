import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { Child, setPiInvocation } from "../src/child.ts";
import subagents from "../src/index.ts";
import { harness } from "./harness.ts";
import { fakeUI } from "./ui-helpers.ts";

function load(tool?: (t: any) => void) {
  const h = harness();
  if (tool) h.pi.registerTool = tool;
  const bus = new Map<string, ((d: any) => void)[]>();
  h.pi.events = {
    emit: (c: string, d: unknown) => { for (const fn of bus.get(c) ?? []) fn(d); },
    on: (c: string, fn: (d: any) => void) => { bus.set(c, [...(bus.get(c) ?? []), fn]); return () => undefined; },
  } as any;
  subagents(h.pi);
  return h;
}

const ask = async (h: ReturnType<typeof load>, args: string, probe: boolean, ctx?: unknown) => {
  const req: any = { version: 1, name: "subagents", args, probe, ctx };
  h.pi.events.emit("pifi.web-command.v1", req);
  return { req, view: probe ? undefined : await req.view };
};

const ctx = { sessionManager: { getBranch: () => [], getSessionId: () => "s" } };

test("claims the list, stats and one run, not actions", async () => {
  const h = load();
  for (const a of ["", "stats", "stats all", "stats --all", "show abc123"]) expect((await ask(h, a, true)).req.accept).toBe(true);
  for (const a of ["stop all", "stop abc123 --ask", "steer abc123", "resume abc123", "abc123"]) expect((await ask(h, a, true)).req.accept).toBeUndefined();
});

test("the list says when there are no runs and offers the stats", async () => {
  const { view } = await ask(load(), "", false, ctx);
  expect(view.title).toBe("Subagent runs");
  expect(view.body).toEqual({ t: "text", text: "No subagent runs in this session." });
  expect(view.actions.map((a: any) => a.command)).toEqual(["/subagents stats", "/subagents stats all"]);
});

test("stats view has tables and a way back", async () => {
  const { view } = await ask(load(), "stats", false, ctx);
  expect(view.title).toBe("Subagent stats");
  expect(view.body.children.filter((c: any) => c.t === "table")).toHaveLength(2);
  expect(view.actions).toEqual([{ label: "Back to runs", command: "/subagents" }]);
});

const record = (id: string, status: string) => ({ type: "custom", customType: "subagents:run", data: { id, agent: "scout", task: "look around", label: "Look", model: "m/x", thinking: "low", byJev: {}, status, turns: 2, tokens: 10, cost: 0.5, seconds: 4, outputPath: `/nonexistent/${id}/output.md`, output: "found it", async: true } });
const branch = (...entries: unknown[]) => ({ sessionManager: { getBranch: () => entries, getSessionId: () => "s" } });

test("a run's view has its latest result and offers resume only for a resumable one", async () => {
  const h = load();
  const c = branch(record("aaa111", "stopped"), record("bbb222", "done"));
  const list = (await ask(h, "", false, c)).view;
  expect(list.actions.map((a: any) => a.command)).toEqual(["/subagents show bbb222", "/subagents show aaa111", "/subagents stats", "/subagents stats all"]);
  const stopped = (await ask(h, "show aaa111", false, c)).view;
  expect(stopped.title).toBe("Look");
  expect(JSON.stringify(stopped.body)).toContain("found it");
  expect(stopped.actions.map((a: any) => a.command)).toEqual(["/subagents show aaa111", "/subagents resume aaa111", "/subagents"]);
  const done = (await ask(h, "show bbb222", false, c)).view;
  expect(done.actions.map((a: any) => a.command)).toEqual(["/subagents show bbb222", "/subagents"]);
  expect((await ask(h, "show zzz", false, c)).view.body).toEqual({ t: "text", text: "No such run in this session." });
});

const session = async () => {
  const h = load();
  const ui = fakeUI();
  const entries: unknown[] = [];
  const c = h.ctx({ ui, sessionManager: { getBranch: () => entries, getSessionId: () => "s" } });
  await h.emit("session_start", { type: "session_start" }, c);
  const command = (args: string) => h.commands.get("subagents").handler(args, c);
  return { h, ui, entries, command, note: () => ui.notes.at(-1) };
};

test("steer and resume read the run at action time and refuse what is not theirs", async () => {
  const x = await session();
  await x.command("steer nope hello");
  expect(x.note()).toBe("No run nope in this session.");
  x.entries.push(record("bbb222", "done"), record("ccc333", "stopped"));
  await x.command("steer bbb222 hello");
  expect(x.note()).toMatch(/^Run bbb222 is not running in this session \(done\)/u);
  await x.command("resume bbb222");
  expect(x.note()).toMatch(/^Run bbb222 is done; only a stopped or lost run can be resumed/u);
  await x.command("resume nope");
  expect(x.note()).toBe("No run nope on this branch.");
  x.entries.length = 0;
  await x.command("resume ccc333");
  expect(x.note()).toBe("No run ccc333 on this branch.");
  await x.h.emit("session_shutdown", { type: "session_shutdown" }, x.h.ctx({ ui: x.ui }));
});

test("a live run is steered with an asked message and stopped only after a yes", async () => {
  const steer = vi.spyOn(Child.prototype, "steer");
  setPiInvocation({ command: process.execPath, args: [path.join(import.meta.dirname, "fixtures", "fake-pi-loop.mjs")] });
  try {
    let tool: any;
    const h = load((t) => (tool = t));
    const ui = fakeUI();
    const c = h.ctx({ ui, cwd: mkdtempSync(path.join(tmpdir(), "subagents-web-")), model: { provider: "p", id: "m" }, sessionManager: { getBranch: () => h.entries.map((e) => ({ type: "custom", ...e })), getSessionId: () => "s" } });
    await h.emit("session_start", { type: "session_start" }, c);
    const command = (args: string) => h.commands.get("subagents").handler(args, c);
    const started = await tool.execute("t1", { task: "loop forever", agent: "general", model: "p/m", thinking: "low", async: true }, undefined, undefined, c);
    const id = started.details.runs[0].id as string;
    const view = (await ask(h, `show ${id}`, false, c)).view;
    expect(view.actions.map((a: any) => a.label)).toEqual(["Refresh", "Steer", "Stop", "Back to runs"]);
    const inputs: string[] = [];
    (ui as any).input = async (title: string) => { inputs.push(title); return "try harder"; };
    await command(`steer ${id}`);
    expect(inputs).toHaveLength(1);
    expect(steer).toHaveBeenLastCalledWith("try harder");
    expect(ui.notes.at(-1)).toMatch(/^Steered /u);
    let answer = false;
    (ui as any).confirm = async () => answer;
    await command(`stop ${id} --ask`);
    expect((await ask(h, `show ${id}`, false, c)).view.body.children[0].text).toBe("Status: running");
    answer = true;
    await command(`stop ${id} --ask`);
    expect(ui.notes.at(-1)).toMatch(/^Stopping /u);
    await vi.waitFor(async () => expect((await ask(h, `show ${id}`, false, c)).view.body.children[0].text).toBe("Status: stopped"), { timeout: 10_000 });
    expect((await ask(h, `show ${id}`, false, c)).view.actions.map((a: any) => a.label)).toEqual(["Refresh", "Resume", "Back to runs"]);
    await command(`resume ${id}`);
    const next = new RegExp(`^Resumed ${id} as (\\w+) in the background`, "u").exec(ui.notes.at(-1)!)?.[1];
    expect(next).toBeDefined();
    expect((await ask(h, `show ${next}`, false, c)).view).toMatchObject({ title: "loop forever (resumed)" });
    await command(`stop ${next}`);
    await vi.waitFor(async () => expect((await ask(h, `show ${next}`, false, c)).view.body.children[0].text).toBe("Status: stopped"), { timeout: 10_000 });
    await h.emit("session_shutdown", { type: "session_shutdown" }, c);
  } finally {
    setPiInvocation(undefined);
    steer.mockRestore();
  }
}, 20_000);
