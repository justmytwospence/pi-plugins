import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, vi } from "vitest";
import { HostActivity, ownerKey, safeLabel, safeProject } from "../src/host-activity.ts";
import type { Task } from "../src/registry.ts";
import { readHistory } from "../src/scheduling-history.ts";
import { buildHostView, validateHostView, type HostJob, type HostView } from "../src/host-view.ts";

test("activity publishes only safe fields and removes its owner record", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-activity-")));
  const activity = new HostActivity({ dir, now: () => 100_000, lock: () => false, readView: () => undefined, publish: () => {} });
  const task = { id: "abcde", activityId: "12345678-1234-4123-8123-123456789abc", name: "secret", command: "secret command", cwd: dir, sessionId: "session", startedAt: 100_000, status: "running" } as Task;
  try {
    activity.track(task, "Build");
    const name = readdirSync(dir).find(n => n.startsWith("owner-"))!;
    const value = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    assert.equal(value.jobs[0].label, "Build");
    assert.equal(value.jobs[0].id, task.activityId);
    assert.ok(!JSON.stringify(value).includes("secret"));
    activity.ended(task);
    assert.ok(!readdirSync(dir).includes(name));
  } finally { activity.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test("records a non-last ending once using task time and survives unsafe history", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-activity-")));
  const activity = new HostActivity({ dir, now: () => 200_000, lock: () => false, publish: () => {} });
  const task = { id: "a", activityId: "12345678-1234-4123-8123-123456789abc", kind: "job", cwd: dir, sessionId: "s", requestedAt: 90_000, startedAt: 95_000, endedAt: 100_000, status: "done", demand: { load: "bounded", workers: 1 } } as Task;
  const other = { ...task, id: "b", activityId: "12345678-1234-4123-8123-123456789abd" };
  try {
    activity.track(task); activity.track(other); activity.ended(task); activity.ended(task);
    const history = readHistory(dir, process.getuid!(), 200_000);
    assert.equal(history.outcomes.length, 1); assert.equal(history.outcomes[0]?.endedAt, 100_000);
    rmSync(path.join(dir, "history-v1"), { recursive: true });
    mkdirSync(path.join(dir, "history-v1"), { mode: 0o755 });
    activity.ended(other);
    assert.equal(readdirSync(dir).filter(n => n.startsWith("owner-")).length, 0);
  } finally { activity.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test("idle viewers can read, but passive render reads do not sample or perform I/O", () => {
  vi.useFakeTimers();
  let reads = 0, changes = 0;
  const view: HostView = { version: 1, sampledAt: 100_000, memory: "unknown", partial: false, jobs: [] };
  const activity = new HostActivity({ now: () => 100_000, readView: () => { reads++; return view; } });
  try {
    assert.equal(activity.current(), undefined);
    assert.equal(reads, 0);
    const unsubscribe = activity.subscribe(() => { changes++; });
    assert.equal(activity.current(), view);
    assert.equal(reads, 1);
    vi.advanceTimersByTime(5_000);
    assert.equal(reads, 2);
    assert.equal(changes, 1);
    unsubscribe();
    vi.advanceTimersByTime(15_000);
    assert.equal(reads, 2);
  } finally { activity.dispose(); vi.useRealTimers(); }
});

test("wire fixture is accepted; legacy ordering is not a claim about rank", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/host-activity.json", import.meta.url), "utf8"));
  assert.ok(validateHostView(fixture));
  const jobs: HostJob[] = [1, 2, 2, 3].map((submittedAt, index) => ({
    id: `00000000-0000-4000-8000-00000000000${index}`, ownerKey: "a".repeat(64),
    project: "Local", label: "Build", load: "legacy", submittedAt, state: "queued", reason: "CPU 100%",
  }));
  const view = buildHostView([{ jobs }], undefined, { memory: "normal", partial: false }, 100_000);
  assert.deepEqual(view.jobs.map(row => row.earlier), [0, 1, 1, 3]);
  assert.ok(view.jobs.every(row => row.ahead === undefined && row.reason === "CPU busy"));
  assert.equal(validateHostView({ ...view, jobs: [{ ...view.jobs[0], pgid: 42 }] }), false);
});

test("owner markers are stable, domain separated hashes", () => {
  assert.match(ownerKey("session"), /^[0-9a-f]{64}$/);
  assert.equal(ownerKey("session"), ownerKey("session"));
  assert.notEqual(ownerKey("session"), ownerKey("other"));
});

test("only safe explicit names become owner-visible labels", () => {
  const id = "12345678-1234-4123-8123-123456789abc";
  assert.equal(safeLabel("Build docs", id), "Build docs");
  for (const name of [undefined, "npm install", "a/b", "TOKEN=example", "https://example.com", "x\u001b[31m", "x\u202ey", "a".repeat(30)]) {
    assert.equal(safeLabel(name, id), "Job 123456");
  }
});

test("project names identify worktrees without exposing paths", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-activity-test-"));
  try {
    const repo = path.join(root, "repo");
    const worktree = path.join(repo, ".worktrees", "branch");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(path.join(repo, ".git"));
    writeFileSync(path.join(worktree, ".git"), "gitdir: ignored");
    assert.equal(safeProject(repo), "repo");
    assert.equal(safeProject(worktree), "repo:branch");
    assert.equal(safeProject(root), "Local");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
