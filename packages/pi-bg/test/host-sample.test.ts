import { describe, expect, it } from "vitest";
import { readFileSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDarwinProcesses, parseLinuxStat, parseProcessTime, sampleGroups, type ProcessSample } from "../src/host-sample.ts";
import { buildHostView, validateHostView } from "../src/host-view.ts";
import { openPrivate, readPrivateJson, replacePrivateJson } from "../src/admission-files.ts";

const p = (pid: number, pgid: number, cpuMs: number, start = "1", comm = "worker"): ProcessSample => ({ pid, pgid, cpuMs, start, comm });
describe("host process samples", () => {
  it("parses Darwin times and ps rows", () => {
    expect(parseProcessTime("2-03:04:05.50")).toBe(183845500);
    expect(parseProcessTime("12:03.2")).toBe(723200);
    expect(parseProcessTime("1:72:02")).toBeUndefined();
    expect(parseDarwinProcesses(" 12 10 Mon Jun  9 12:34:56 2025  1:02.50 /bin/pi\n")[0]).toEqual({ pid: 12, pgid: 10, start: "Mon Jun  9 12:34:56 2025", cpuMs: 62500, comm: "/bin/pi" });
  });
  it("parses Linux stat with parentheses and ignores child time", () => {
    const stat = "12 (hello ) (world)) S 1 10 0 0 0 0 0 0 0 0 120 30 999 999 0 0 0 0 765 0";
    expect(parseLinuxStat(stat, 100)).toEqual({ pid: 12, pgid: 10, start: "765", cpuMs: 1500, comm: "hello ) (world)" });
    expect(parseLinuxStat(stat, 0)).toBeUndefined();
  });
  it("sums matching groups and excludes their pi processes", () => {
    const before = [p(1, 20, 0), p(2, 20, 0, "a", "pi"), p(3, 30, 0, "b", "/usr/bin/pi")];
    const after = [p(1, 20, 4000), p(2, 20, 1000, "a", "pi"), p(3, 30, 500, "b", "/usr/bin/pi")];
    const value = sampleGroups(before, after, 2000, [20, 99]);
    expect(value.groups.get(20)).toBe(2.5);
    expect(value.groups.get(99)).toBeUndefined();
    expect(value.piCores).toBe(0.25);
    expect(value.partial).toBe(false);
    expect(sampleGroups(before, before, 2000, [20]).groups.get(20)).toBe(0);
  });
  it("marks reused, vanished and new processes and short intervals incomplete", () => {
    expect(sampleGroups([p(1, 20, 100)], [p(1, 20, 200, "new")], 2000, [20])).toMatchObject({ partial: true });
    expect(sampleGroups([p(1, 20, 100)], [], 2000, [20]).partial).toBe(true);
    expect(sampleGroups([], [p(2, 20, 100)], 2000, [20]).groups.get(20)).toBeUndefined();
    expect(sampleGroups([p(1, 20, 100)], [p(1, 20, 50)], 2000, [20]).partial).toBe(true);
    expect(sampleGroups([], [], 10, [20]).partial).toBe(true);
    expect(sampleGroups([p(20, 20, 0), p(21, 20, 0)], [p(20, 20, 4000)], 2000, [20])).toMatchObject({ partial: true, groups: new Map([[20, 2]]) });
    expect(sampleGroups([p(20, 20, 0), p(21, 20, 0)], [p(20, 20, 1000, "new"), p(21, 20, 1000)], 2000, [20]).groups.get(20)).toBeUndefined();
  });
});

describe("host wire and files", () => {
  it("validates fixture and rejects extra and sensitive properties", () => {
    const value = JSON.parse(readFileSync(new URL("./fixtures/host-activity.json", import.meta.url), "utf8"));
    expect(validateHostView(value)).toBe(true);
    expect(validateHostView({ ...value, command: "secret" })).toBe(false);
    expect(validateHostView({ ...value, jobs: [{ ...value.jobs[0], pgid: 1 }] })).toBe(false);
    expect(validateHostView({ ...value, jobs: [{ ...value.jobs[0], fraction: 2 }] })).toBe(false);
    expect(buildHostView([{ jobs: [{ ...value.jobs[0], pgid: 12 }] }], undefined, { memory: "normal", partial: false, groups: new Map([[12, 2.54]]) }, value.sampledAt).jobs[0]?.cores).toBe(2.5);
  });
  it("uses private temporary test files and never creates an absent permit when probing", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-host-test-"));
    const uid = process.getuid!();
    try {
      expect(() => openPrivate(dir, "permit-123e4567-e89b-42d3-a456-426614174000-bulk-1.lock", uid, false)).toThrow();
      replacePrivateJson(dir, "current.json", uid, { ok: true }, 100);
      expect(readPrivateJson(dir, "current.json", uid, 100)).toEqual({ ok: true });
      expect(() => readPrivateJson(dir, "../current.json", uid, 100)).toThrow();
      writeFileSync(path.join(dir, "current.json"), "{broken");
      expect(() => readPrivateJson(dir, "current.json", uid, 100)).toThrow();
      symlinkSync("current.json", path.join(dir, "queue-v1.json"));
      expect(() => replacePrivateJson(dir, "queue-v1.json", uid, {}, 100)).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
