import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { replacePrivateJson } from "../src/admission-files.ts";
import { HostMonitor } from "../src/host-monitor.ts";
import type { HostView } from "../src/host-view.ts";

test("monitor samples live owners once and never probes an empty host", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-monitor-"));
  const uid = process.getuid!();
  const name = "owner-12345678-1234-4123-8123-123456789abc.json";
  let now = 100_000, probes = 0;
  const views: HostView[] = [];
  const monitor = new HostMonitor({ dir, uid, now: () => now, monotonic: () => now, lock: () => true, readView: () => undefined, publish: v => views.push(v), cpus: () => [], host: async () => ({}), processes: async () => { probes++; return []; } });
  try {
    await monitor.tick(new AbortController().signal);
    assert.equal(probes, 0);
    assert.deepEqual(views.at(-1)?.jobs, []);
    replacePrivateJson(dir, name, uid, { version: 1, renewedAt: now, jobs: [{ id: "12345678-1234-4123-8123-123456789abc", ownerKey: "a".repeat(64), project: "Local", label: "Build", submittedAt: now, load: "legacy", state: "queued" }] }, 256 * 1024);
    await monitor.tick(new AbortController().signal);
    assert.equal(probes, 1);
    assert.equal(views.at(-1)?.jobs[0]?.label, "Build");
    now += 16_000;
    await monitor.tick(new AbortController().signal);
    assert.equal(probes, 1);
    assert.deepEqual(views.at(-1)?.jobs, []);
  } finally { monitor.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("six observers share one process scan per interval and can take over after a handoff", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-monitor-"));
  const uid = process.getuid!();
  const id = "12345678-1234-4123-8123-123456789abc";
  let now = 100_000, scans = 0, elections = 0;
  let view: HostView | undefined;
  const opts = {
    dir, uid, now: () => now, monotonic: () => now,
    lock: () => { elections++; return true; }, readView: () => view, publish: (v: HostView) => { view = v; },
    cpus: () => [], host: async () => ({}), processes: async () => { scans++; return []; },
  };
  const monitors = Array.from({ length: 6 }, () => new HostMonitor(opts));
  const signal = new AbortController().signal;
  try {
    for (let i = 0; i <= 24; i++, now += 5_000) {
      replacePrivateJson(dir, `owner-${id}.json`, uid, { version: 1, renewedAt: now, jobs: [
        { id, ownerKey: "a".repeat(64), project: "Local", label: "Build", submittedAt: 100_000, load: "legacy", state: "queued" },
      ] }, 256 * 1024);
      for (const monitor of monitors) await monitor.tick(signal);
    }
    assert.equal(scans, 25);
    assert.equal(elections, 1);
    monitors.shift()!.stop();
    now += 6_000;
    for (const monitor of monitors) await monitor.tick(signal);
    assert.equal(scans, 26);
    assert.equal(elections, 2);
  } finally {
    for (const monitor of monitors) monitor.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh follower view avoids election and native probes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-monitor-"));
  let locks = 0, probes = 0;
  const view: HostView = { version: 1, sampledAt: 100_000, memory: "unknown", partial: false, jobs: [] };
  const monitor = new HostMonitor({ dir, uid: process.getuid!(), now: () => 100_001, lock: () => { locks++; return true; }, readView: () => view, processes: async () => { probes++; return []; } });
  try { await monitor.tick(new AbortController().signal); assert.equal(locks, 0); assert.equal(probes, 0); }
  finally { monitor.stop(); rmSync(dir, { recursive: true, force: true }); }
});
