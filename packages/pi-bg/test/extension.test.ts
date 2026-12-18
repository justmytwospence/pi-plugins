import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fakeCtx, fakePi, until } from "./fake.ts";

// No native telemetry or ambient host queue in the in-process Pi fixture.
vi.mock("../src/registry.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/registry.ts")>();
  const local = new real.Registry();
  return { ...real, registry: () => local };
});

let dir: string;
const cleanups = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const cleanup of [...cleanups]) await cleanup();
  cleanups.clear();
});
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bg-ext-"));
  process.env.PI_BG_DIR = dir;
});
afterAll(() => {
  delete process.env.PI_BG_DIR;
});

async function load(session?: { id: string; hasUI?: boolean }) {
  const { default: piBg } = await import("../src/index.ts");
  const f = fakePi();
  piBg(f.pi as any);
  const c = fakeCtx(dir);
  if (session) {
    c.ctx.sessionManager.getSessionId = () => session.id;
    if (session.hasUI === false) Object.assign(c.ctx, { hasUI: false, mode: "print" });
  }
  for (const h of f.handlers.get("session_start") ?? []) await h({ reason: "startup" }, c.ctx);
  const call = (tool: string, params: any, signal?: AbortSignal) => f.tools.get(tool).execute("call", params, signal, undefined, c.ctx);
  const cleanup = () => shutdown();
  const shutdown = async (reason = "quit") => {
    for (const h of f.handlers.get("session_shutdown") ?? []) await h({ reason }, c.ctx);
    if (reason !== "reload") cleanups.delete(cleanup);
  };
  cleanups.add(cleanup);
  const textOf = (r: any) => r.content.map((p: any) => p.text).join("\n");
  return { ...f, ...c, call, shutdown, textOf };
}

describe("pi-bg", () => {
  it("publishes private-free work facts without changing job delivery", async () => {
    const x = await load({ id: "session-facts" });
    (x.pi as any).appendEntry = () => {};
    await x.call("bg_run", { command: "printf secret; exit 3", kind: "job", name: "private" });
    const facts = x.emitted.filter((e) => e.channel === "execution:work:v1").map((e) => e.data);
    const id = facts[0]?.id;
    expect(id).toBeTruthy();
    expect(facts).toContainEqual({ sessionId: "session-facts", producer: "bg", id, status: "failed", kind: "job", ready: false, exitCode: 3 });
    for (const fact of facts) {
      expect(Object.keys(fact).every((key) => ["sessionId", "producer", "id", "status", "kind", "ready", "exitCode"].includes(key))).toBe(true);
      expect(JSON.stringify(fact)).not.toMatch(/secret|private/);
    }
    await x.shutdown();
  });
  it("requires cooperative declarations on managed finite jobs", async () => {
    const x = await load();
    const submit = (params: object) => x.call("bg_run", { command: "true", kind: "job", ...params });
    await expect(submit({ bounded: true })).rejects.toThrow(/bounded.*heavy/);
    await expect(submit({ workers: 1 })).rejects.toThrow(/workers.*heavy/);
    for (const workers of [0, 0.5, -1, 65536, NaN]) await expect(submit({ heavy: true, workers })).rejects.toThrow(/integer/);
    await expect(submit({ heavy: true, bounded: true, kind: "service" })).rejects.toThrow(/heavy.*finite jobs/);
    expect(x.tools.get("bg_run").promptGuidelines.join(" ")).toContain("Never remove heavy");
    await x.shutdown();
  });

  it("rejects heavy services before starting a task", async () => {
    const x = await load();
    await expect(x.call("bg_run", { command: "true", kind: "service", heavy: true })).rejects.toThrow(/finite jobs/);
    await x.shutdown();
  });

  it("draws bg_run as a background Bash row whose result line follows the task live, and wake-ups as one row", async () => {
    const x = await load();
    const run = x.tools.get("bg_run");
    expect(run.ccstyleOwnResult).toBe(true);
    const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    expect(run.renderCall({ command: "sleep 1.6", kind: "job" }, plain, { isError: false, isPartial: false, executionStarted: false }).render(200)[0].trimEnd()).toBe(" ? Background job · sleep 1.6 · job");
    const r = await x.call("bg_run", { command: 'echo 1/4 > "$PI_BG_PROGRESS"; sleep 1.6', kind: "job", name: "fit" });
    expect(r.details.id).toBeTruthy();
    let redraws = 0;
    const view = run.renderResult(r, { expanded: false, isPartial: false }, plain, { invalidate: () => redraws++ });
    await until(() => /25%/.test(view.render(200)[0]), 4_000);
    expect(view.render(200)[0]).toMatch(/^   ↳ fit running · 25% ██░░░░░░ · 0:0\d$/u);
    await until(() => /exit 0/.test(view.render(200)[0]), 6_000);
    expect(view.render(200)[0]).toMatch(/^   ↳ fit exit 0 after 0:0\d$/u);
    expect(redraws).toBeGreaterThan(0);
    const wake = x.renderers.get("pi-bg");
    const msg = { content: "Background job fit (ab12c) ended: exit 0 after 0:02.\n\nLast lines", details: { tasks: [{ id: "ab12c", kind: "end", status: "done" }] } };
    expect(wake(msg, { expanded: false }, plain).render(200)[0]).toMatch(/^ ✓ Background job fit \(ab12c\) ended: exit 0 after 0:02\. · /u);
    expect(wake(msg, { expanded: true }, plain).render(200).join("\n")).toMatch(/Last lines/);
    const failed = { ...msg, details: { tasks: [{ id: "ab12c", kind: "end", status: "failed" }] } };
    expect(wake(failed, { expanded: false }, plain).render(200)[0].startsWith(" ✗ ")).toBe(true);
    await x.shutdown();
  });

  it("shows the shared expand hint in collapsed report rows", async () => {
    const x = await load();
    const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    const view = x.tools.get("bg_wait").renderResult({ content: [{ type: "text", text: "one\ntwo" }] }, { expanded: false, isPartial: false }, plain, {});
    expect(view.render(200)[0]).toMatch(/^   ↳ one · .+ to expand$/u);
    await x.shutdown();
  });

  it("redraws a live row once per tick even though each redraw re-renders it with a fresh invalidate", async () => {
    const x = await load();
    const run = x.tools.get("bg_run");
    const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    const r = await x.call("bg_run", { command: "sleep 3", kind: "job", name: "slow" });
    // Pi's invalidate re-renders the row at once, and every render hands over a new invalidate.
    let redraws = 0;
    const render = (): void => {
      run.renderResult(r, { expanded: false, isPartial: false }, plain, {
        toolCallId: "call-1",
        invalidate: () => {
          redraws++;
          if (redraws < 1_000) render();
        },
      });
    };
    render();
    await until(() => redraws > 0, 3_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The elapsed clock may cross a second boundary meanwhile, so a second redraw is legitimate; a runaway is not.
    expect(redraws).toBeLessThanOrEqual(2);
    await x.shutdown();
  });

  (process.env.PI_TEST_FULL ? it : it.skip)("same tick real process delivers failure to startup and wait", async () => {
    const x = await load();
    const run = x.tools.get("bg_run").execute("run-concurrent", { command: "echo concurrent-failure; exit 2", kind: "job", name: "concurrent" }, undefined, undefined, x.ctx);
    const wait = x.tools.get("bg_wait").execute("wait-concurrent", { id: "concurrent", timeout: 1 }, undefined, undefined, x.ctx);
    const [started, waited] = await Promise.all([run, wait]);
    expect(x.textOf(started)).toMatch(/ended at once/);
    expect(x.textOf(waited)).toMatch(/exit 2[\s\S]*concurrent-failure/);
    expect(x.textOf(waited)).not.toMatch(/Still running/);
    expect(x.sent).toEqual([]);
  }, 5_000);

  it("reports a command that fails at once in bg_run's own result", async () => {
    const x = await load();
    const r = x.textOf(await x.call("bg_run", { command: "echo nope; exit 2", kind: "job", name: "bad" }));
    expect(r).toMatch(/ended at once/);
    expect(r).toMatch(/exit 2/);
    expect(r).toMatch(/nope/);
    await x.shutdown();
    expect(x.sent).toEqual([]);
  });

  it("wakes the agent when a job ends, holding herdr:background meanwhile", async () => {
    const x = await load();
    const r = x.textOf(await x.call("bg_run", { command: "sleep 2; echo built", kind: "job", name: "build" }));
    expect(r).toMatch(/Started build/);
    const hold = x.emitted.find((e) => e.channel === "herdr:background" && e.data.active);
    expect(hold?.data.label).toBe("build");
    expect(x.emitted.find((e) => e.channel === "agent:background" && e.data.active)?.data).toEqual(hold?.data);
    // The pill under the prompt, not a footer status, shows it in the TUI.
    expect(x.status.get("bg")).toBeUndefined();
    expect(x.widgetLines()).toEqual([" ○ 1 task"]);
    await until(() => x.sent.length > 0, 5_000);
    const wake = x.sent[0];
    expect(wake?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(wake?.message.content).toMatch(/Background job build .* ended: exit 0/);
    expect(wake?.message.content).toMatch(/built/);
    expect(x.emitted.some((e) => e.channel === "herdr:background" && e.data.active === false && e.data.id === hold?.data.id)).toBe(true);
    await x.shutdown();
  });

  it("bg_wait returns the outcome in the turn, with no wake-up", async () => {
    const x = await load();
    await x.call("bg_run", { command: "sleep 2; echo done-waiting", kind: "job", name: "w" });
    const r = x.textOf(await x.call("bg_wait", {}));
    expect(r).toMatch(/exit 0/);
    expect(r).toMatch(/done-waiting/);
    expect(x.working.some((m) => m?.startsWith("Waiting on w"))).toBe(true);
    expect(x.working.at(-1)).toBeUndefined();
    await new Promise((res) => setTimeout(res, 200));
    expect(x.sent).toEqual([]);
    await x.shutdown();
  });

  it("bg_wait stops when the user sends a message; the job still wakes the agent later", async () => {
    const x = await load();
    await x.call("bg_run", { command: "sleep 4", kind: "job", name: "long" });
    setTimeout(() => {
      x.state.pending = true;
    }, 300);
    const r = x.textOf(await x.call("bg_wait", { id: "long" }));
    expect(r).toMatch(/user sent a message/);
    expect(r).toMatch(/Still running: long/);
    x.state.pending = false;
    await until(() => x.sent.length > 0, 8_000);
    expect(x.sent[0]?.message.content).toMatch(/long/);
    await x.shutdown();
  });

  describe("ending the turn with a job running", () => {
    const settle = (x: Awaited<ReturnType<typeof load>>) => {
      const h = x.handlers.get("agent_before_settle")?.[0];
      if (!h) throw new Error("no agent_before_settle handler");
      // As Pi sends it after an ordinary reply: the context ends with the assistant message, so it
      // cannot continue until the outcome entry is added.
      return h({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false, context: { canContinue: false } }, x.ctx) as Promise<any>;
    };

    it("keeps the turn open until the job ends, then continues the run with its outcome", async () => {
      const x = await load();
      await x.call("bg_run", { command: "sleep 3.5; echo settled", kind: "job", name: "tests" });
      const started = Date.now();
      const r = await settle(x);
      expect(Date.now() - started).toBeGreaterThan(500);
      expect(r.continue).toBe(true);
      expect(r.entries).toHaveLength(1);
      expect(r.entries[0].type).toBe("custom_message");
      expect(r.entries[0].content).toMatch(/Background job tests .* ended: exit 0/);
      expect(r.entries[0].content).toMatch(/settled/);
      expect(JSON.parse(JSON.stringify(r.entries[0])).details["pi-plugins.transcript.v1"]).toEqual({ version: 1, checkpoint: { id: expect.any(String), kind: "report" } });
      expect(x.working.some((m) => m?.startsWith("Waiting on tests"))).toBe(true);
      expect(x.working.at(-1)).toBeUndefined();
      // Pi took its indicator down at agent_end: the wait puts it back, and the continued run's turn owns it.
      expect(x.visible).toEqual([true]);
      // herdr is told the turn only waited, and that the wait is over.
      const waits = x.emitted.filter((e) => e.channel === "herdr:waiting").map((e) => e.data);
      expect(waits).toEqual([{ active: true, label: "tests", id: waits[0].id }, { active: false, id: waits[0].id }]);
      for (const h of x.handlers.get("turn_start") ?? []) await h({}, x.ctx);
      for (const h of x.handlers.get("agent_settled") ?? []) await h({}, x.ctx);
      expect(x.visible).toEqual([true]);
      // Delivered in the turn: no wake-up follows.
      await new Promise((res) => setTimeout(res, 300));
      expect(x.sent).toEqual([]);
      await x.shutdown();
    });

    it("does not wait when a message is queued, when nothing is running, or after an abort", async () => {
      const x = await load();
      expect(await settle(x)).toEqual({});
      await x.call("bg_run", { command: "sleep 30", kind: "service", name: "srv" });
      expect(await settle(x)).toEqual({});
      await x.call("bg_run", { command: "sleep 2", kind: "job", name: "job" });
      x.state.pending = true;
      expect(await settle(x)).toEqual({});
      x.state.pending = false;
      const h = x.handlers.get("agent_before_settle")![0];
      expect(await h({ type: "agent_before_settle", outcome: "aborted", entries: [], continue: false, context: { canContinue: false } }, x.ctx)).toEqual({});
      expect(x.working).toEqual([]);
      expect(x.visible).toEqual([]);
      await x.shutdown();
    });

    it("waits for settle outside work and continues the run with its result", async () => {
      const x = await load();
      x.pi.events.emit("bg:external", { id: "subagent-call:1", label: 'subagent "audit"', state: "running", settle: true });
      setTimeout(() => x.pi.events.emit("bg:external", { id: "subagent-call:1", label: 'subagent "audit"', state: "done", settle: true, result: 'Subagent "audit" finished after 3s:\n\nfindings' }), 300);
      const r = await settle(x);
      expect(r.continue).toBe(true);
      expect(r.entries).toHaveLength(1);
      expect(r.entries[0].type).toBe("custom_message");
      expect(r.entries[0].content).toContain("findings");
      expect(r.entries[0].details.tasks).toEqual([{ id: "subagent-call:1", kind: "end", status: "done" }]);
      expect(x.emitted.some((e) => e.channel === "bg:external-consumed" && e.data.id === "subagent-call:1")).toBe(true);
      const waits = x.emitted.filter((e) => e.channel === "herdr:waiting").map((e) => e.data);
      expect(waits).toEqual([{ active: true, label: 'subagent "audit"', id: waits[0].id }, { active: false, id: waits[0].id }]);
      await x.shutdown();
    });

    it("ignores outside work without settle", async () => {
      const x = await load();
      x.pi.events.emit("bg:external", { id: "marimo:fit.py", label: "fit.py", state: "running" });
      expect(await settle(x)).toEqual({});
      await x.shutdown();
    });

    it("does not wait when an earlier handler already continues the run", async () => {
      const x = await load();
      await x.call("bg_run", { command: "sleep 2", kind: "job", name: "job" });
      const h = x.handlers.get("agent_before_settle")![0];
      expect(await h({ type: "agent_before_settle", outcome: "completed", entries: [], continue: true, context: { canContinue: true } }, x.ctx)).toEqual({});
      await x.shutdown();
    });

    it("keeps entries proposed by earlier handlers", async () => {
      const x = await load();
      await x.call("bg_run", { command: "sleep 2.5", kind: "job", name: "short" });
      const prev = { type: "custom_message", customType: "other", content: "earlier", display: true };
      const h = x.handlers.get("agent_before_settle")![0];
      const r = (await h({ type: "agent_before_settle", outcome: "completed", entries: [prev], continue: false, context: { canContinue: false } }, x.ctx)) as any;
      expect(r.entries).toHaveLength(2);
      expect(r.entries[0]).toBe(prev);
      expect(r.continue).toBe(true);
      await x.shutdown();
    });

    it("stops on Esc or a typed message; the job still wakes the agent later", async () => {
      const x = await load();
      await x.call("bg_run", { command: "sleep 4", kind: "job", name: "long" });
      setTimeout(() => x.press("\x1b"), 300);
      expect(await settle(x)).toEqual({});
      expect(x.working.at(-1)).toBeUndefined();
      // The run settles after the interrupted wait: the raised indicator comes down, the default stays shown.
      expect(x.visible).toEqual([true]);
      for (const h of x.handlers.get("agent_settled") ?? []) await h({}, x.ctx);
      expect(x.visible).toEqual([true, false, true]);
      setTimeout(() => {
        x.state.pending = true;
      }, 300);
      expect(await settle(x)).toEqual({});
      x.state.pending = false;
      await until(() => x.sent.length > 0, 8_000);
      expect(x.sent[0]?.message.content).toMatch(/Background job long .* ended/);
      await x.shutdown();
    });
  });

  it("a headless session in the same process (an in-process planner) neither sees nor disturbs the main session's tasks", async () => {
    const main = await load({ id: "main" });
    await main.call("bg_run", { command: "sleep 5; echo main-done", kind: "job", name: "mainjob" });
    const planner = await load({ id: "planner", hasUI: false });
    // The planner's start did not forget or claim the main session's work, and lists nothing of it.
    expect(planner.textOf(await planner.call("bg_logs", {}))).toBe("No background tasks.");
    expect(planner.textOf(await planner.call("bg_wait", {}))).toMatch(/^Nothing to wait for/u);
    await planner.call("bg_run", { command: "sleep 30", kind: "job", name: "plannerjob" });
    expect(main.textOf(await main.call("bg_logs", {}))).not.toMatch(/plannerjob/u);
    expect(main.widgetLines()).toEqual([" ○ 1 task"]);
    // The planner is shut down (quit): its job dies, the main session's job keeps running and wakes only the main agent.
    await planner.shutdown("quit");
    await new Promise((res) => setTimeout(res, 300));
    expect(main.textOf(await main.call("bg_logs", {}))).toMatch(/mainjob.*running/u);
    await until(() => main.sent.length > 0, 8_000);
    expect(main.sent[0]?.message.content).toMatch(/mainjob .* ended: exit 0/u);
    expect(planner.sent).toEqual([]);
    await main.shutdown();
  }, 15_000);

  it("wakes the agent once when a service is ready, and bg_kill stops it without a wake-up", async () => {
    const x = await load();
    const r = x.textOf(await x.call("bg_run", { command: "sleep 2; echo 'ready on :8000'; sleep 30", kind: "service", name: "srv", ready: "ready on" }));
    expect(r).toMatch(/woken once/);
    expect(x.emitted.some((e) => e.channel === "herdr:background")).toBe(false);
    await until(() => x.sent.length > 0, 5_000);
    expect(x.sent[0]?.message.content).toMatch(/srv .* is ready: ready on :8000/);
    expect(x.sent[0]?.message.details?.["pi-plugins.transcript.v1"]).toBeUndefined();
    const k = x.textOf(await x.call("bg_kill", { id: "srv" }));
    expect(k).toMatch(/Stopped srv/);
    expect(x.emitted.some((e) => e.channel === "bg:killed")).toBe(true);
    await new Promise((res) => setTimeout(res, 200));
    expect(x.sent.length).toBe(1);
    await x.shutdown();
  });

  it("bg_logs lists and greps; bg_wait waits on outside work", async () => {
    const x = await load();
    await x.call("bg_run", { command: "printf 'a\\nERROR b\\nc\\n'; sleep 2", kind: "job", name: "logs" });
    const list = x.textOf(await x.call("bg_logs", {}));
    expect(list).toMatch(/logs {2}job {2}running/);
    const g = x.textOf(await x.call("bg_logs", { id: "logs", grep: "error" }));
    expect(g).toMatch(/1 lines matching error:\nERROR b/);
    x.pi.events.emit("bg:external", { id: "marimo:fit.py", label: "fit.py", state: "running" });
    setTimeout(() => x.pi.events.emit("bg:external", { id: "marimo:fit.py", label: "fit.py", state: "done", summary: "ran 0:01" }), 300);
    const w = x.textOf(await x.call("bg_wait", { id: "marimo:fit.py" }));
    expect(w).toBe("fit.py (marimo:fit.py): done · ran 0:01");
    await x.shutdown();
  });

  it("bg_wait renders an outside result as Markdown and its own reports verbatim", async () => {
    const x = await load();
    x.pi.events.emit("bg:external", { id: "subagent:a1", label: "audit · general", state: "running" });
    setTimeout(
      () => x.pi.events.emit("bg:external", { id: "subagent:a1", label: "audit · general", state: "done", summary: "done after 3s", result: "## Findings\n\n- **one** thing\n- `two`" }),
      200,
    );
    const r = await x.call("bg_wait", { id: "subagent:a1" });
    expect(r.content.map((c: any) => c.text)).toEqual(["audit · general (subagent:a1): done · done after 3s", "## Findings\n\n- **one** thing\n- `two`"]);
    expect(r.details).toMatchObject({ markdown: [1], "pi-plugins.transcript.v1": { version: 1, checkpoint: { id: "call", kind: "report" } } });
    const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t, underline: (t: string) => t, strikethrough: (t: string) => t };
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme("dark");
    const lines = x.tools.get("bg_wait").renderResult(r, { expanded: true }, theme).render(80).map((l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());
    expect(lines.map((l: string) => l.trim())).toContain("audit · general (subagent:a1): done · done after 3s");
    expect(lines.map((l: string) => l.trim())).toContain("Findings");
    expect(lines.some((l: string) => /^\s*[-•] one thing$/u.test(l))).toBe(true);
    expect(lines.join("\n")).not.toMatch(/\*\*|##/u);
    await x.shutdown();
  });

  it("the pill: 1 task, then the failure in the error color until the next message; ↓ Enter opens the dialog", async () => {
    const x = await load();
    await x.call("bg_run", { command: "sleep 2; echo bad; exit 3", kind: "job", name: "flaky" });
    expect(x.widgetLines()).toEqual([" ○ 1 task"]);
    // ↓ at an empty prompt selects it; Enter opens the dialog.
    expect(x.press("\x1b[B")).toBe(true);
    expect(x.widgetLines()?.[0]).toMatch(/^ ● 1 task +enter view · esc back$/u);
    expect(x.press("\r")).toBe(true);
    expect(x.opened).toHaveLength(1);
    const dialog = x.overlay(0);
    const lines: string[] = dialog.render(100);
    expect(lines[0]).toContain("◀ esc · Background tasks · not your main session");
    expect(lines[1]).toContain("1 running · 0 ended");
    // It covers the screen.
    expect(lines).toHaveLength(40);
    // One source: no tags.
    expect(lines.join("\n")).toMatch(/ ● flaky  sleep 2; echo bad; exit 3/u);
    dialog.handleInput("\x1b");
    await until(() => x.sent.length > 0, 5_000);
    // Failed: the pill keeps a red count until the user's next message. Back out of the dialog, it is selected again.
    expect(x.widgetLines()?.[0]).toMatch(/^ ● tasks +· 1 failed +enter view · esc back$/u);
    expect(x.press("\x1b")).toBe(true);
    expect(x.widgetLines()).toEqual([" ○ tasks · 1 failed"]);
    for (const h of x.handlers.get("input") ?? []) await h({ source: "interactive", text: "ok" }, x.ctx);
    expect(x.widgets.has("pi-bg-pill")).toBe(false);
    await x.shutdown();
  });

  it("the dialog: the waiting tag, enter opens the log and comes back, x stops (twice), x dismisses an ended task", async () => {
    const x = await load();
    await x.call("bg_run", { command: "echo one; sleep 3", kind: "job", name: "slow" });
    const waiting = x.call("bg_wait", { id: "slow", timeout: 1 });
    await new Promise((r) => setTimeout(r, 300));
    void x.commands.get("tasks").handler("", x.ctx);
    await until(() => x.opened.length === 1);
    let dialog = x.overlay(0);
    expect(dialog.render(100).join("\n")).toMatch(/slow  echo one; sleep 3 +waiting/u);
    await waiting;
    // Enter: the log viewer; when it closes, the dialog again on the same task.
    dialog.handleInput("\r");
    await until(() => x.opened.length === 2);
    const viewer = x.overlay(1);
    expect(viewer.render(100).join("\n")).toContain("one");
    viewer.handleInput("\x1b");
    await until(() => x.opened.length === 3);
    dialog = x.overlay(2);
    expect(dialog.render(100).join("\n")).toContain(" ● slow");
    dialog.handleInput("x");
    expect(dialog.render(100).at(-2)).toContain("x again to stop slow");
    dialog.handleInput("x");
    await until(() => /slow.*■/u.test(dialog.render(100).join("\n")), 5_000);
    expect(dialog.render(100).at(-2)).toContain("x dismiss");
    dialog.handleInput("x");
    expect(dialog.render(100).join("\n")).toContain("No tasks currently running");
    dialog.handleInput("\x1b");
    await x.shutdown();
  }, 15_000);

  it("another source that throws cannot break the dialog: its rows are left out, its view failing returns to the list", async () => {
    const { ACTIVITY_SECTION } = await import("../src/activity.ts");
    const x = await load();
    await x.call("bg_run", { command: "sleep 3", kind: "job", name: "mine" });
    let broken = true;
    const flaky = {
      id: "subagents",
      title: "subagents",
      entries: () => {
        if (broken) throw new Error("boom");
        return [{ key: "r1", label: "scout", detail: "look", status: "running", stats: "1s", startedAt: 0 }];
      },
      open: async () => {
        throw new Error("no view");
      },
      stop: () => {
        throw new Error("no stop");
      },
    };
    x.pi.events.emit(ACTIVITY_SECTION, { section: flaky });
    void x.commands.get("tasks").handler("", x.ctx);
    await until(() => x.opened.length === 1);
    expect(x.overlay(0).render(100).join("\n")).toContain("mine");
    broken = false;
    const dialog = x.overlay(0);
    dialog.handleInput("\x1b[B");
    dialog.handleInput("x");
    dialog.handleInput("x");
    dialog.handleInput("\r");
    // The failed view returns to the dialog.
    await until(() => x.opened.length === 2);
    x.overlay(1).handleInput("\x1b");
    await x.shutdown();
  });

  it("a click on the pill opens the dialog", async () => {
    const x = await load();
    await x.call("bg_run", { command: "sleep 3", kind: "job", name: "clicky" });
    const w = x.widgetComponent();
    w.render(120);
    const mouse = (type: string) => w.handleMouse({ type, button: "left", x: 3, y: 0, clickCount: 1, screenX: 0, screenY: 0, width: 120, height: 1, shift: false, alt: false, ctrl: false });
    // A press is taken, so pi turns its release into a click for this widget.
    expect(mouse("press")).toEqual({ handled: true, render: false });
    expect(mouse("click")).toEqual({ handled: true });
    expect(x.opened).toHaveLength(1);
    await x.shutdown();
  });

  it("with pi-subagents: hosted, it draws no pill; its source lists, opens, stops and dismisses; the dialog lists other sources", async () => {
    const { ACTIVITY_HOST, ACTIVITY_SECTION } = await import("../src/activity.ts");
    const x = await load();
    const offered = x.emitted.filter((e) => e.channel === ACTIVITY_SECTION);
    expect(offered).toHaveLength(1);
    const section = offered[0]?.data.section;
    // A host that loads later asks again.
    x.pi.events.emit(ACTIVITY_HOST, {});
    expect(x.emitted.filter((e) => e.channel === ACTIVITY_SECTION)).toHaveLength(2);
    section.setHosted(true);
    await x.call("bg_run", { command: "echo out; sleep 3", kind: "job", name: "hosted" });
    expect(x.widgets.has("pi-bg-pill")).toBe(false);
    expect(x.status.get("bg")).toBeUndefined();
    expect(x.emitted.some((e) => e.channel === "activity:changed")).toBe(true);
    expect(section.pill(Date.now())).toEqual({ label: "1 task" });
    const entries = section.entries(Date.now());
    expect(entries).toMatchObject([{ label: "hosted", detail: "echo out; sleep 3", status: "running" }]);
    // Another source (pi-subagents' runs) shows in the dialog under its own heading.
    const runs = { id: "subagents", title: "subagents", entries: () => [{ key: "r1", label: "scout", detail: "look around", status: "running", stats: "12s", startedAt: 0 }], open: async () => {} };
    x.pi.events.emit(ACTIVITY_SECTION, { section: runs });
    void section.openDialog(x.ctx.ui);
    const text = x.overlay(0).render(100).join("\n");
    // One list: the oldest running first, each row tagged with what it is.
    expect(text).toMatch(/● subagent scout  look around[\s\S]*○ task\s+hosted  echo out; sleep 3/u);
    x.overlay(0).handleInput("\x1b");
    section.stop(entries[0].key);
    await until(() => section.entries(Date.now())[0]?.status === "stopped", 5_000);
    section.dismiss(entries[0].key);
    expect(section.entries(Date.now())).toEqual([]);
    // The host goes away: our own pill is back when there is something to show.
    section.setHosted(false);
    await x.call("bg_run", { command: "sleep 3", kind: "job", name: "again" });
    expect(x.widgets.has("pi-bg-pill")).toBe(true);
    await x.shutdown();
    expect(x.emitted.some((e) => e.channel === "activity:gone")).toBe(true);
  });

  it("a wake-up waits while the agent works (Esc would drop a queued one), then goes out once it settles; bg_logs meanwhile delivers it", async () => {
    const x = await load();
    // The agent's turn is running (it is calling tools).
    x.state.busy = true;
    await x.call("bg_run", { command: "sleep 1.7; echo a", kind: "job", name: "first" });
    await x.call("bg_run", { command: "sleep 1.8; echo b", kind: "job", name: "second" });
    await new Promise((r) => setTimeout(r, 2_000));
    expect(x.sent).toEqual([]);
    // The agent reads one log itself; only the other is still owed.
    await x.call("bg_logs", { id: "first" });
    x.state.busy = false;
    for (const h of x.handlers.get("agent_settled") ?? []) await h({}, x.ctx);
    expect(x.sent).toHaveLength(1);
    expect(x.sent[0]?.message.content).toMatch(/second/u);
    expect(x.sent[0]?.message.content).not.toMatch(/Background job first/u);
    await x.shutdown();
  }, 15_000);

  it("a job that ends during a reload wakes the agent once the new session is up", async () => {
    const x = await load();
    await x.call("bg_run", { command: "sleep 2", kind: "job", name: "across" });
    await x.shutdown("reload");
    await new Promise((r) => setTimeout(r, 1_000));
    expect(x.sent).toEqual([]);
    for (const h of x.handlers.get("session_start") ?? []) await h({ reason: "reload" }, x.ctx);
    await until(() => x.sent.length > 0, 2_000);
    expect(x.sent[0]?.message.content).toMatch(/Background job across .* ended: exit 0/u);
    await x.shutdown();
  });

  it("a service has no timeout", async () => {
    const x = await load();
    await expect(x.call("bg_run", { command: "true", kind: "service", timeout: 5 })).rejects.toThrow(/timeout. is for jobs/u);
    await x.shutdown();
  });

  it("bg_wait without an id waits for the agent's jobs only, and bg_run checks its cwd", async () => {
    const x = await load();
    await x.commands.get("tasks").handler("run sleep 3", x.ctx);
    expect(x.textOf(await x.call("bg_wait", {}))).toMatch(/^Nothing to wait for/u);
    await x.call("bg_run", { command: "sleep 2.5; echo mine", kind: "job", name: "mine" });
    const r = x.textOf(await x.call("bg_wait", {}));
    expect(r).toMatch(/mine \(job/u);
    await expect(x.call("bg_run", { command: "true", kind: "job", cwd: "/no/such/dir" })).rejects.toThrow(/No such directory/u);
    await x.shutdown();
  });

  it("kills its tasks when the session ends, but not on reload", async () => {
    const x = await load();
    await x.call("bg_run", { command: "sleep 30", kind: "job", name: "a" });
    await x.shutdown("reload");
    const { registry } = await import("../src/registry.ts");
    const t = registry().find("a");
    expect(t?.status).toBe("running");
    for (const h of x.handlers.get("session_start") ?? []) await h({ reason: "reload" }, x.ctx);
    await x.shutdown("quit");
    expect(t?.status).toBe("killed");
    expect(x.sent).toEqual([]);
  });

  it("marimo: a server gets its name and ready line alone; with an annotation, its row shows the kernel and bg_wait waits for the cells", async () => {
    const x = await load();
    // A fake marimo server: what `marimo edit --no-token nb/fit.py` prints, then it serves.
    const cmd = "sleep 0.3; echo '  ➜  URL: http://localhost:2718'; sleep 30 # marimo edit --no-token nb/fit.py";
    const start = x.textOf(await x.call("bg_run", { command: cmd, kind: "service" }));
    expect(start).toMatch(/^Started marimo fit\.py \(service /u);
    const id = /service (\w+),/u.exec(start)?.[1] ?? "";
    await until(() => x.emitted.some((e) => e.channel === "bg:tasks" && e.data.tasks.some((t: any) => t.id === id && t.ready)), 3_000);
    // Up, and nothing tied to it: bg_wait returns at once.
    expect(x.textOf(await x.call("bg_wait", { id }))).toMatch(/ready/u);
    // pi-marimo: the notebook it serves runs a cell.
    x.pi.events.emit("bg:external", { id: "marimo:nb/fit.py", label: "fit.py: Model fit", state: "running" });
    x.pi.events.emit("bg:annotate", { task: id, by: "pi-marimo", detail: "fit.py: running Model fit", wait: ["marimo:nb/fit.py"] });
    const list = x.textOf(await x.call("bg_logs", {}));
    expect(list).toMatch(/marimo fit\.py[^\n]*\n {4}fit\.py: running Model fit \(bg_wait \w+ waits for marimo:nb\/fit\.py\)/u);
    // Listed under the task, not again on its own.
    expect(list).not.toMatch(/outside work/u);
    setTimeout(() => x.pi.events.emit("bg:external", { id: "marimo:nb/fit.py", label: "fit.py", state: "done", summary: "ran 0:01" }), 300);
    // Another task can finish while waiting; its measured duration depends on the real clock.
    expect(x.textOf(await x.call("bg_wait", { id }))).toMatch(
      /^fit\.py \(marimo:nb\/fit\.py\): done · ran 0:01(?:\n\nAlso while you waited:\n- marimo fit\.py \(\w+\) ended: signal SIGTERM after (?:\d+:\d{2}|\d+h\d{2}m)\. bg_logs \w+ for its output\.)?$/u,
    );
    // The short form finds the nested notebook too.
    expect(x.textOf(await x.call("bg_wait", { id: "marimo:fit.py" }))).toBe("fit.py (marimo:nb/fit.py): done · ran 0:01");
    // Idle now: bg_wait on the server says so.
    x.pi.events.emit("bg:annotate", { task: id, by: "pi-marimo", detail: "fit.py: idle", wait: ["marimo:nb/fit.py"] });
    expect(x.textOf(await x.call("bg_wait", { id }))).toMatch(/Nothing is running in it: fit\.py: idle\./u);
    // No detail clears it.
    x.pi.events.emit("bg:annotate", { task: id, by: "pi-marimo" });
    expect(x.textOf(await x.call("bg_logs", {}))).not.toMatch(/idle/u);
    await x.shutdown();
  }, 15_000);

  it("bg:stop stops this session's running task (pi-marimo's S in a notebook view), and only that", async () => {
    const x = await load();
    const start = x.textOf(await x.call("bg_run", { command: "sleep 30", kind: "service", name: "srv" }));
    const id = /service (\w+)/u.exec(start)?.[1] ?? "";
    x.pi.events.emit("bg:stop", { task: "nope" });
    x.pi.events.emit("bg:stop", {});
    expect(x.emitted.some((e) => e.channel === "bg:killed")).toBe(false);
    x.pi.events.emit("bg:stop", { task: id });
    await until(() => x.emitted.some((e) => e.channel === "bg:killed" && e.data.id === id), 5_000);
    await x.shutdown();
  }, 15_000);

  it("marimo: a job the notebook rows stand for leaves /tasks and the pill, and bg_wait on the notebook waits on the job", async () => {
    const x = await load();
    const section = x.emitted.filter((e) => e.channel === "activity:section").map((e) => e.data.section).find((s: any) => s.id === "bg");
    const start = x.textOf(await x.call("bg_run", { command: "sleep 2.5; echo fitted", kind: "job", name: "fit" }));
    const id = /job (\w+)/u.exec(start)?.[1] ?? "";
    expect(section.pill(Date.now())).toEqual({ label: "1 task" });
    x.pi.events.emit("bg:external", { id: "marimo:fit.py", label: "fit.py: Model fit", state: "running" });
    x.pi.events.emit("bg:annotate", { task: id, by: "pi-marimo", detail: "fit.py: running Model fit", wait: ["marimo:fit.py"], represented: true });
    expect(section.entries(Date.now())).toEqual([]);
    expect(section.pill(Date.now())).toBeUndefined();
    // Waiting on the notebook returns the job's own result, with its output.
    expect(x.textOf(await x.call("bg_wait", { id: "marimo:fit.py" }))).toMatch(/fit[\s\S]*fitted/u);
    // Ended, the job is a row again (its log stays reachable).
    expect(section.entries(Date.now())).toMatchObject([{ label: "fit", status: "done" }]);
    await x.shutdown();
  }, 10_000);

  it("hosts another source's pill while no one hosts it: one pill, `1 task · 1 notebook`; hosted itself, it lets go", async () => {
    const x = await load();
    const calls: Array<[boolean, string | undefined]> = [];
    let busy = true;
    const guest = {
      id: "marimo",
      title: "notebooks",
      noun: "notebook",
      entries: () => [],
      open: async () => undefined,
      pill: () => (busy ? { label: "1 notebook" } : undefined),
      setHosted: (on: boolean, host?: string) => void calls.push([on, host]),
    };
    x.pi.events.emit("activity:section", { section: guest });
    expect(calls).toEqual([[true, "bg"]]);
    expect(x.widgetLines()).toEqual([" ○ 1 notebook"]);
    await x.call("bg_run", { command: "sleep 5", kind: "job", name: "s" });
    expect(x.widgetLines()).toEqual([" ○ 1 task · 1 notebook"]);
    busy = false;
    x.pi.events.emit("activity:changed", { id: "marimo" });
    expect(x.widgetLines()).toEqual([" ○ 1 task"]);
    // pi-subagents hosts us: the guest goes back to it.
    const ours = x.emitted.filter((e) => e.channel === "activity:section").map((e) => e.data.section).find((s: any) => s.id === "bg");
    ours.setHosted(true);
    expect(calls.at(-1)).toEqual([false, "bg"]);
    await x.shutdown();
  });

  it("shows progress a task reports: the row, the pill, the waiting message, the agent's text and the snapshot", async () => {
    const { ACTIVITY_SECTION } = await import("../src/activity.ts");
    const x = await load();
    const section = x.emitted.filter((e) => e.channel === "activity:section").map((e) => e.data.section).find((s: any) => s.id === "bg");
    await expect(x.call("bg_run", { command: "true", kind: "job", progress: String.raw`\d+%` })).rejects.toThrow(/capture group/);
    const r = x.textOf(await x.call("bg_run", { command: `echo "450/1000 fold 3" > "$PI_BG_PROGRESS"; sleep 3`, kind: "job", name: "fit" }));
    expect(r).toMatch(/Started fit/);
    await until(() => section.entries(Date.now())[0]?.stats.includes("45%"), 4_000);
    const row = section.entries(Date.now())[0];
    expect(row.stats).toMatch(/^45% · 0:0\d ████░░░░░░$/u);
    expect(row.detail).toMatch(/^fold 3 · echo/);
    expect(x.widgetLines()).toEqual([" ○ 1 task · 45%"]);
    expect(x.textOf(await x.call("bg_logs", {}))).toMatch(/fit {2}job {2}running 0:0\d {2}45% \(450\/1000, fold 3\)/);
    const snap = x.emitted.filter((e) => e.channel === "bg:tasks").at(-1)?.data.tasks[0];
    expect(snap.progress).toEqual({ fraction: 0.45, source: "file", count: "450/1000", note: "fold 3" });
    // bg_wait shows the progress in its transcript row; the working message only names the task.
    const wait = x.tools.get("bg_wait");
    const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    const rows: string[] = [];
    await wait.execute("wait-call", {}, undefined, (partial: any) => {
      rows.push(wait.renderResult(partial, { expanded: false, isPartial: true }, plain, { toolCallId: "wait-call", invalidate: () => {} }).render(200)[0]);
    }, x.ctx);
    expect(rows[0]).toMatch(/^   ↳ fit running · 45% ███░░░░░ · 0:0\d$/u);
    expect(x.working.some((m) => m === "Waiting on fit…")).toBe(true);
    expect(x.working.some((m) => m?.includes("█"))).toBe(false);
    await x.shutdown();
  });

  it("says where a declared progress comes from", async () => {
    const x = await load();
    const r = x.textOf(await x.call("bg_run", { command: "sleep 3", kind: "job", name: "t", progress: "pytest" }));
    expect(r).toMatch(/Progress: read as pytest output/);
    const s = x.textOf(await x.call("bg_run", { command: "sleep 3", kind: "job", name: "u", progress: String.raw`row (\d+) of (\d+)` }));
    expect(s).toMatch(/Progress: from log lines matching row/);
    await x.shutdown();
  });
});

