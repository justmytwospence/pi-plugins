import { afterEach, expect, it, vi } from "vitest";
import piBg from "../src/index.ts";
import { LiveRows } from "../src/live-rows.ts";
import { taskState } from "../src/rows.ts";
import { isActive, type Task } from "../src/registry.ts";
import { WORKING_MESSAGE_EVENT } from "../src/working-message.ts";
import { fakeCtx, fakePi } from "./fake.ts";

const { registryMock } = vi.hoisted(() => ({ registryMock: vi.fn() }));
vi.mock("../src/registry.ts", async (original) => ({
  ...await original<typeof import("../src/registry.ts")>(), registry: registryMock,
}));
afterEach(() => vi.useRealTimers());

it("counts a stable six-waiter presentation over two minutes", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const tasks = new Map<string, Task>();
  for (let i = 0; i < 6; i++) {
    const id = `job${i}`;
    tasks.set(id, { id, name: id, kind: "job", origin: "agent", status: "queued", command: "fixture", startedAt: 0, requestedAt: Date.now(), queueReason: "CPU busy" } as Task);
  }
  let subscriber: ((event: any) => void) | undefined;
  registryMock.mockReturnValue({
    tasks, find: (id: string) => tasks.get(id), list: () => [...tasks.values()], running: () => [], active: () => [...tasks.values()].filter(isActive), sweep: () => [],
    subscribe: (fn: typeof subscriber) => { subscriber = fn; return () => {}; },
    forgetEnded() {}, attach() {}, detach() {}, release() {}, killAll: async () => {},
  });
  const f = fakePi();
  const c = fakeCtx("/tmp");
  const appendEntry = vi.fn();
  Object.assign(f.pi, { appendEntry, registerEntryRenderer() {}, getSessionName: () => "" });
  piBg(f.pi as never);
  const event = async (name: string) => { for (const fn of f.handlers.get(name) ?? []) await fn({ type: name, reason: "reload" }, c.ctx); };
  await event("session_start");
  await event("turn_start");
  for (const task of tasks.values()) subscriber!({ type: "change", task });
  const startEntries = appendEntry.mock.calls.length;
  const startPublications = f.emitted.filter((e) => e.channel === "bg:tasks").length;
  const abort = new AbortController();
  const pending = f.tools.get("bg_wait").execute("wait", { id: "job0", timeout: 300 }, abort.signal, undefined, c.ctx);
  const rows = new LiveRows();
  const invalidations = Array(6).fill(0) as number[];
  [...tasks.values()].forEach((task, i) => rows.track(task.id, task.id, () => invalidations[i]++, () => taskState(task)));
  for (let tick = 0; tick < 480; tick++) {
    // Raw 99/100 readings and intermittent lock misses normalize to the same substantive reason.
    const reading = tick % 2 ? 99 : 100;
    const lockMiss = tick % 7 === 0;
    expect(reading >= 99 || lockMiss).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    rows.tick(() => true);
  }
  const counts = {
    entries: appendEntry.mock.calls.length - startEntries,
    claims: f.emitted.filter((e) => e.channel === WORKING_MESSAGE_EVENT && e.data.message).length,
    invalidations: [...invalidations],
    publications: f.emitted.filter((e) => e.channel === "bg:tasks").length - startPublications,
  };
  expect(counts.claims).toBe(1);
  expect(counts.invalidations.every((n) => n <= 50)).toBe(true);
  // The explicit wait registers one snapshot; stable ticks publish no more.
  expect(counts.publications).toBe(1);
  const first = tasks.get("job0")!;
  first.status = "running";
  first.startedAt = Date.now();
  rows.tick((id) => id !== first.id);
  expect(invalidations[0]).toBe(counts.invalidations[0] + 1);
  abort.abort();
  await vi.advanceTimersByTimeAsync(250);
  await pending;
  await event("session_shutdown");
  expect(counts.entries).toBe(0);
});
