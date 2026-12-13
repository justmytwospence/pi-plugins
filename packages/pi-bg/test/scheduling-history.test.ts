import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { loadBreakdown, readHistory, recordOutcome, recordSample, summarize } from "../src/scheduling-history.ts";
import type { HostView } from "../src/host-view.ts";
import type { Task } from "../src/registry.ts";

const uid = process.getuid!();
const now = 30_000_000;
const job = { id: "id", ownerKey: "owner", project: "secret", label: "secret", state: "running", load: "bulk", submittedAt: now, cores: 1.24 } as const;
const view = (): HostView => ({ version: 1, sampledAt: now, memory: "normal", partial: false, cpuCount: 8, busyPercent: 50, piCores: 1, jobs: [job, { ...job, id: "other", load: "unmanaged", cores: 2 }, { ...job, id: "queued", state: "queued", reason: "CPU busy" }] });
const task = (): Task => ({ kind: "job", activityId: "random-secret-id", requestedAt: now - 3000, startedAt: now - 2000, endedAt: now - 1000, demand: { load: "bulk", workers: 2 }, status: "done", command: "secret command" }) as Task;
const temp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "history-")));

test("breakdown uses managed groups only, keeps Pi in outside, and handles incomplete readings", () => {
  assert.deepEqual(loadBreakdown(view()), { managed: 1.2, outside: 2.8 });
  assert.deepEqual(loadBreakdown({ ...view(), partial: true }), {});
  assert.deepEqual(loadBreakdown({ ...view(), jobs: [{ ...job, cores: undefined }] }), {});
  assert.deepEqual(loadBreakdown({ ...view(), busyPercent: undefined }), { managed: 1.2 });
  assert.deepEqual(loadBreakdown({ ...view(), busyPercent: 10 }), { managed: 1.2 });
  assert.deepEqual(loadBreakdown({ ...view(), busyPercent: 15 }), { managed: 1.2, outside: 0 });
});

test("bounded slots are private, replace deterministically, validate and never disclose identifiers", () => {
  const dir = temp();
  try {
    recordOutcome(dir, uid, task()); recordOutcome(dir, uid, { ...task(), status: "failed" });
    recordSample(dir, uid, view()); recordSample(dir, uid, { ...view(), sampledAt: now + 1 });
    const historyDir = path.join(dir, "history-v1");
    assert.equal(statSync(historyDir).mode & 0o777, 0o700);
    const names = readdirSync(historyDir); assert.equal(names.length, 2);
    for (const name of names) { assert.equal(statSync(path.join(historyDir, name)).mode & 0o777, 0o600); assert.doesNotMatch(readFileSync(path.join(historyDir, name), "utf8"), /secret|random-secret-id|owner/); }
    const history = readHistory(dir, uid, now + 1);
    assert.equal(history.outcomes[0]?.status, "failed");
    assert.equal(history.samples[0]?.blocked["cpu-busy"], 1);
    assert.equal(history.samples[0]?.running, 1);
    assert.equal(readHistory(dir, uid, now + 6 * 3600_000 + 2).outcomes.length, 0);
    const bad = path.join(historyDir, "job-0000.json"); writeFileSync(bad, '{"secret":true}', { mode: 0o600 });
    assert.equal(readHistory(dir, uid, now + 1).skipped, 1);
    rmSync(bad); symlinkSync(names[0]!, bad);
    assert.equal(readHistory(dir, uid, now + 1).skipped, 1);
    rmSync(bad); linkSync(path.join(historyDir, names[0]!), bad);
    assert.equal(readHistory(dir, uid, now + 1).skipped, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sample slots roll over at six hours and future entries are excluded", () => {
  const dir = temp();
  try {
    recordSample(dir, uid, view());
    recordSample(dir, uid, { ...view(), sampledAt: now + 21_600_000 });
    assert.equal(readdirSync(path.join(dir, "history-v1")).length, 1);
    assert.equal(readHistory(dir, uid, now).samples.length, 0);
    assert.equal(readHistory(dir, uid, now + 21_600_000).samples.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("summary includes never started, nearest-rank timings and observed rate", () => {
  const outcomes = [task(), { ...task(), startedAt: 0, status: "killed" }, { ...task(), requestedAt: now - 7200_000, startedAt: now - 7100_000 }] .map(t => ({ v: 1 as const, requestedAt: t.requestedAt!, startedAt: t.startedAt, endedAt: t.endedAt!, load: "bulk" as const, workers: 2, status: t.status as "done" | "killed" }));
  const summary = summarize({ outcomes, samples: [], skipped: 0 }) as any;
  assert.equal(summary.bulk1To2.count, 3); assert.equal(summary.bulk1To2.neverStarted, 1);
  assert.equal(summary.bulk1To2.queueMs.p50, 1000); assert.equal(summary.bulk1To2.queueMs.p95, 100_000);
  assert.equal(summary.bounded.queueMs.p50, null); assert.ok(summary.observedSuccessfulCompletionsPerHour > 0);
});

test("unsafe history cannot prevent recording calls or leak on read", () => {
  const dir = temp();
  try {
    mkdirSync(path.join(dir, "history-v1"), { mode: 0o700 }); chmodSync(path.join(dir, "history-v1"), 0o755);
    assert.doesNotThrow(() => recordOutcome(dir, uid, task()));
    assert.doesNotThrow(() => recordSample(dir, uid, view()));
    assert.throws(() => readHistory(dir, uid, now));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI reads an empty HOME without creating files", () => {
  const dir = temp();
  try {
    const output = execFileSync(process.execPath, ["scripts/history.mjs"], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, HOME: dir, XDG_RUNTIME_DIR: "" }, encoding: "utf8" });
    assert.equal(JSON.parse(output).samples.count, 0); assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
