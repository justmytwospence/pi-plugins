import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import piBg from "../src/index.ts";
import { fakeCtx, fakePi } from "./fake.ts";

test("consumption clears resolved waiter snapshots without hiding status or the first report", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bg-external-consumed-"));
  vi.stubEnv("PI_BG_DIR", path.join(dir, "bg"));
  const f = fakePi();
  const bus = createEventBus();
  f.pi.events = bus as typeof f.pi.events;
  const c = fakeCtx(dir);
  piBg(f.pi as any);
  const lifecycle = async (name: string) => { for (const fn of f.handlers.get(name) ?? []) await fn({ reason: "startup" }, c.ctx); };
  const wait = () => f.tools.get("bg_wait").execute("wait", { id: "other:job" }, undefined, undefined, c.ctx);
  try {
    await lifecycle("session_start");
    bus.emit("bg:external", { id: "other:job", label: "outside", state: "running" });
    const first = wait();
    const second = wait();
    bus.emit("bg:external", { id: "other:job", label: "outside", state: "failed", result: "stale report" });
    // A partial read can republish a narrower report after resolution but before either waiter resumes.
    bus.emit("bg:external", { id: "other:job", label: "outside", state: "failed", result: "secret report" });
    const a = JSON.stringify(await first);
    const b = JSON.stringify(await second);
    expect(a).toContain("secret report");
    expect(a).not.toContain("stale report");
    expect(b).not.toContain("secret report");
    expect(b).toContain("failed");
    const later = JSON.stringify(await wait());
    expect(later).toContain("failed");
    expect(later).not.toContain("secret report");
  } finally {
    await lifecycle("session_shutdown");
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
