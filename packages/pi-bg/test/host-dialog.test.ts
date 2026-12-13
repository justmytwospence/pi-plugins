import { describe, expect, it, vi } from "vitest";
import { HostQueueView } from "../src/host-dialog.ts";
import { TasksDialog } from "../src/dialog.ts";
import type { HostView } from "../src/host-view.ts";

const now = 1_700_000_000_000;
const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
const view = (): HostView => ({
  version: 1, sampledAt: now, cpuCount: 18, busyPercent: 98, memory: "normal", partial: false,
  jobs: [
    { id: "a", ownerKey: "other", project: "alpha", label: "Build", state: "running", load: "legacy", submittedAt: now - 10000, startedAt: now - 9000, cores: 1.2 },
    { id: "b", ownerKey: "own", project: "beta", label: "Test", state: "queued", load: "legacy", submittedAt: now - 5000, earlier: 1, reason: "CPU busy" },
  ],
});
const render = (host: HostQueueView, width = 100) => host.render(width, 20, theme, now).join("\n");

describe("host queue", () => {
  it("selects the own waiter, retains it across reorder, and exposes read-only details", () => {
    const host = new HostQueueView("own");
    const data = view();
    host.update(data);
    expect(render(host)).toContain("› queued · beta · Test · This session");
    host.update({ ...data, jobs: [...data.jobs].reverse() });
    host.handleInput("\r");
    expect(render(host)).toContain("Waiting: CPU busy · 1 earlier");
    expect(host.handleInput("x")).toBe(true);
    expect(host.handleInput("\x1b")).toBe(true);
    expect(render(host)).toContain("› queued");
    expect(host.handleInput("\x1b")).toBe(false);
  });

  it("distinguishes empty, stale, partial and narrow views", () => {
    const host = new HostQueueView("own");
    host.update({ ...view(), jobs: [], partial: true });
    expect(render(host)).toContain("No active jobs reported");
    expect(render(host)).toContain("Partial coverage");
    host.update(view());
    expect(render(host, 46)).toContain("CPU busy");
    expect(host.render(80, 20, theme, now + 15_001).join("\n")).toContain("No recent host data");
  });

  it.each([46, 120, 180])("shows fresh bulk sizing and keeps controls read-only at %i columns", (width) => {
    const host = new HostQueueView("own");
    host.update({ ...view(), budget: 16, laneWidth: 2 });
    const screen = render(host, width);
    expect(screen).toContain("Bulk sizing 16 workers · Small lane 2");
    expect(screen).not.toContain("Bulk budget");
    expect(screen).toContain("j/k move · enter details · tab switch");
    expect(host.handleInput("x")).toBe(true);
    host.handleInput("\r");
    expect(render(host, width)).toContain("h/esc list · tab switch");
    expect(host.handleInput("x")).toBe(true);
    const stale = host.render(width, 20, theme, now + 15_001).join("\n");
    expect(stale).toContain("No recent host data");
    expect(stale).not.toContain("Bulk sizing");
    const future = host.render(width, 20, theme, now - 2_001).join("\n");
    expect(future).not.toContain("Bulk sizing");
  });

  it.each([46, 120, 180])("shows aggregate load and all lane users at %i columns", (width) => {
    const host = new HostQueueView("own");
    const base = view();
    host.update({ ...base, jobs: [
      { ...base.jobs[0]!, load: "bounded", project: "alpha", label: "First" },
      { ...base.jobs[0]!, id: "c", load: "bounded", project: "beta", label: "Second" },
      { ...base.jobs[1]!, load: "bounded" },
    ] });
    expect(render(host, width)).toContain(width < 60 ? "Managed 2.4 · Outside 15.2" : "Managed 2.4 cores · Outside 15.2 cores");
    host.handleInput("\r");
    expect(render(host, width)).toContain("Lane user: alpha · First");
    expect(render(host, width)).toContain("Lane user: beta · Second");
    expect(host.render(width, 13, theme, now).join("\n")).not.toContain("Managed");
  });

  it("switches before dispatch and unsubscribes once on close", () => {
    const unsubscribe = vi.fn();
    const done = vi.fn();
    const dialog = new TasksDialog({ terminal: { rows: 20 }, requestRender: vi.fn() }, theme, {
      sections: () => [], ownId: "own", canFollow: false,
      host: { read: view, ownKey: "own", initial: true, subscribe: () => unsubscribe },
    }, done);
    dialog.handleInput("x");
    expect(done).not.toHaveBeenCalled();
    dialog.handleInput("\t");
    expect(dialog.render(100).join("\n")).toContain("Background tasks");
    dialog.handleInput("\x1b");
    dialog.dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
