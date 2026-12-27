import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import piBg from "../src/index.ts";
import { isActive, type Task } from "../src/registry.ts";
import { fakeCtx, fakePi } from "./fake.ts";

const { registryMock } = vi.hoisted(() => ({ registryMock: vi.fn() }));
vi.mock("../src/registry.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/registry.ts")>(),
  registry: registryMock,
}));

function task(id: string, status: Task["status"]): Task {
  return {
    id, name: id, kind: "job", command: "make " + id, cwd: "/tmp", logPath: "/tmp/x.log", sessionId: "test-session",
    startedAt: status === "queued" ? 0 : Date.now(), endedAt: isActive({ status }) ? undefined : Date.now(), status, ready: false, keep: false, origin: "agent",
    delivered: false, readyDelivered: false,
  } as Task;
}

let f: ReturnType<typeof fakePi>;
const tasks = new Map<string, Task>();

beforeEach(async () => {
  vi.useFakeTimers();
  tasks.clear();
  registryMock.mockReturnValue({
    tasks,
    cleared: new Set<string>(),
    find: (ref: string, session?: string) => {
      const t = tasks.get(ref);
      return t && (session === undefined || t.sessionId === session) ? t : undefined;
    },
    kill: vi.fn(async () => undefined),
    list: () => [...tasks.values()],
    running: () => [...tasks.values()].filter((t) => t.status === "running"),
    active: () => [...tasks.values()].filter(isActive),
    forgetEnded: vi.fn(), attach: vi.fn(), detach: vi.fn(), sweep: vi.fn(() => []),
    subscribe: vi.fn(() => () => {}),
    killAll: vi.fn(async () => undefined), release: vi.fn(),
  });
  f = fakePi();
  piBg(f.pi as any);
  const c = fakeCtx("/tmp");
  for (const h of f.handlers.get("session_start") ?? []) await h({ reason: "startup" }, c.ctx);
});
afterEach(async () => {
  for (const h of f.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const ask = async (name: string, args: string, probe: boolean) => {
  const req: any = { version: 1, name, args, probe };
  f.pi.events.emit("pifi.web-command.v1", req);
  return { req, view: probe ? undefined : await req.view };
};

describe("tasks web view", () => {
  it("accepts the bare command and a task's output, not its actions", async () => {
    expect((await ask("tasks", "", true)).req.accept).toBe(true);
    expect((await ask("bg", "", true)).req.accept).toBe(true);
    expect((await ask("tasks", "output 1", true)).req.accept).toBe(true);
    expect((await ask("tasks", "kill 1", true)).req.accept).toBeUndefined();
    expect((await ask("tasks", "kill 1 --ask", true)).req.accept).toBeUndefined();
    expect((await ask("tasks", "clear --ask", true)).req.accept).toBeUndefined();
    expect((await ask("stop", "", true)).req.accept).toBeUndefined();
  });

  it("lists tasks with stop, output and clear actions", async () => {
    tasks.set("a", task("a", "running"));
    tasks.set("b", task("b", "done"));
    const { view } = await ask("tasks", "", false);
    expect(view.title).toBe("Background tasks");
    expect(view.body.t).toBe("section");
    expect(view.actions).toEqual([
      { label: "Stop a", command: "/tasks kill a --ask", tone: "danger" },
      { label: "Output a", command: "/tasks output a" },
      { label: "Output b", command: "/tasks output b" },
      { label: "Clear ended", command: "/tasks clear --ask", tone: "danger" },
    ]);
  });

  it("sorts by request time while queued and never shows it as runtime", async () => {
    vi.setSystemTime(102_000);
    tasks.set("fit", { ...task("fit", "queued"), requestedAt: 95_000 });
    tasks.set("suite", { ...task("suite", "queued"), requestedAt: 90_000, queueReason: "CPU 91%" });
    tasks.set("build", { ...task("build", "running"), startedAt: 101_000, requestedAt: 89_000 });
    const { view } = await ask("tasks", "", false);
    expect(view.body).toMatchObject({
      t: "section",
      children: [
        { t: "text", text: "1 running · 2 queued · 0 ended" },
        { t: "table", rows: [
          ["build", "build", "running", "0:01", "waited 12s", "make build"],
          ["suite", "suite", "queued · CPU 91%", "—", "12s", "make suite"],
          ["fit", "fit", "queued · waiting for host capacity", "—", "7s", "make fit"],
        ] },
      ],
    });
    expect(view.actions.filter((a: any) => a.tone === "danger")).toEqual([
      { label: "Stop build", command: "/tasks kill build --ask", tone: "danger" },
      { label: "Stop suite", command: "/tasks kill suite --ask", tone: "danger" },
      { label: "Stop fit", command: "/tasks kill fit --ask", tone: "danger" },
    ]);
  });

  it("says when there are none", async () => {
    const { view } = await ask("tasks", "", false);
    expect(view.body).toEqual({ t: "text", text: "No background tasks." });
  });

  it("never offers more actions than PiFi accepts, and keeps Clear ended", async () => {
    for (let i = 0; i < 40; i++) tasks.set(`r${i}`, task(`r${i}`, "running"));
    tasks.set("old", task("old", "done"));
    const { view } = await ask("tasks", "", false);
    expect(view.actions).toHaveLength(30);
    expect(view.actions.at(-1).label).toBe("Clear ended");
  });

  it("shows one task's output, progress and actions", async () => {
    const logPath = join(mkdtempSync(join(tmpdir(), "bg-web-")), "a.log");
    writeFileSync(logPath, "epoch 1\nepoch 2\n");
    tasks.set("a", { ...task("a", "running"), logPath });
    const { view } = await ask("tasks", "output a", false);
    expect(view.title).toBe("a");
    expect(JSON.stringify(view.body)).toContain("epoch 1\\nepoch 2");
    expect(view.actions).toEqual([
      { label: "Refresh", command: "/tasks output a" },
      { label: "Stop", command: "/tasks kill a --ask", tone: "danger" },
      { label: "All tasks", command: "/tasks" },
    ]);
    expect((await ask("tasks", "output zz", false)).view.body).toEqual({ t: "text", text: 'No task matches "zz".' });
    tasks.set("other", { ...task("other", "running"), sessionId: "another" });
    expect((await ask("tasks", "output other", false)).view.body).toEqual({ t: "text", text: 'No task matches "other".' });
  });
});

describe("confirmed stop and clear", () => {
  const run = async (name: string, args: string, confirm: () => boolean | Promise<boolean>) => {
    const c = fakeCtx("/tmp");
    const asked: string[] = [];
    (c.ctx.ui as any).confirm = async (title: string) => { asked.push(title); return confirm(); };
    await f.commands.get(name).handler(args, c.ctx);
    return { notes: c.notes, asked };
  };
  const reg = () => registryMock() as { kill: ReturnType<typeof vi.fn>; cleared: Set<string> };

  it("stops only after a yes", async () => {
    tasks.set("a", task("a", "running"));
    await run("tasks", "kill a --ask", () => false);
    await run("stop", "a --ask", () => false);
    await run("stop", "--ask", () => false);
    expect(reg().kill).not.toHaveBeenCalled();
    const yes = await run("tasks", "kill a --ask", () => true);
    expect(yes.asked).toEqual(["Stop a (a)?"]);
    expect(reg().kill).toHaveBeenCalledExactlyOnceWith("a", "user");
  });

  it("reads the task again after the answer", async () => {
    tasks.set("a", task("a", "running"));
    const ended = await run("stop", "a --ask", () => { tasks.set("a", task("a", "done")); return true; });
    expect(reg().kill).not.toHaveBeenCalled();
    expect(ended.notes.at(-1)).toBe("bg: a (a) already ended; nothing stopped.");
  });

  it("clears only the ended tasks the question listed", async () => {
    tasks.set("a", task("a", "done"));
    tasks.set("b", task("b", "running"));
    await run("tasks", "clear --ask", () => false);
    expect(reg().cleared.size).toBe(0);
    await run("tasks", "clear --ask", () => { tasks.set("late", task("late", "done")); return true; });
    expect([...reg().cleared]).toEqual(["a"]);
  });
});
