import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { elapsed, footerStatus, header, liveQueueNow, marimoNote, nameFromCommand, runtime, taskLine } from "../src/format.ts";
import { LogFollower, bounded, cleanLine, grep, head, tail } from "../src/log.ts";
import { type Task, parsePattern } from "../src/registry.ts";
import { MARIMO_READY, marimoName, marimoServer } from "../src/marimo.ts";
import { blocks } from "../src/result-view.ts";
import { taskRecord } from "../src/task-entry.ts";
import { readTranscriptCheckpoint } from "../src/transcript-contract.ts";

const task = (over: Partial<Task>): Task => ({
  id: "abc12",
  name: "tests",
  kind: "job",
  command: "npm test",
  cwd: "/tmp",
  logPath: "/tmp/x.log",
  sessionId: "test-session",
  startedAt: 0,
  status: "running",
  ready: false,
  keep: false,
  origin: "agent",
  delivered: false,
  readyDelivered: false,
  ...over,
});

describe("block results", () => {
  it("preserves markdown indexes while declaring the first report at the aggregate occurrence", () => {
    const result = blocks([{ text: "ready" }, { text: "# Report", markdown: true, checkpoint: { id: "event", kind: "report" } }], "wait-call");
    expect(result.details.markdown).toEqual([1]);
    expect(readTranscriptCheckpoint(result.details)).toEqual({ id: "wait-call", kind: "report" });
    expect(readTranscriptCheckpoint(blocks([{ text: "ready" }], "wait-call").details)).toBeUndefined();
  });
});

describe("format", () => {
  it("elapsed", () => {
    expect(elapsed(45_000)).toBe("0:45");
    expect(elapsed(134_000)).toBe("2:14");
    expect(elapsed(3_900_000)).toBe("1h05m");
  });

  it("names a task from its command", () => {
    expect(nameFromCommand("cd ~/x && FOO=1 npm run test -- --watch")).toBe("npm run test");
    expect(nameFromCommand("pytest")).toBe("pytest");
    expect(nameFromCommand("for i in 1 2 3; do echo $i; done")).toBe("for i in 1 2 3; do echo $i;…");
  });

  it("footer: running jobs, services, then recent ends", () => {
    const now = 200_000;
    const s = footerStatus(
      [
        task({ name: "lint", status: "failed", endedAt: now - 10_000, exitCode: 1 }),
        task({ name: "vite", kind: "service", ready: true }),
        task({ name: "tests", startedAt: now - 134_000 }),
        task({ name: "old", status: "done", endedAt: now - 120_000 }),
      ],
      now,
    );
    expect(s).toBe("bg: tests 2:14 · vite ready · lint ✗");
    expect(footerStatus([], now)).toBeUndefined();
  });

  it("keeps queue time, run time, and unspawned cancellation distinct", () => {
    const queued = task({ status: "queued", startedAt: 0, requestedAt: 100_000, queueReason: "CPU 91%" });
    expect(runtime(queued, 112_000)).toBe("—");
    expect(header(queued, 112_000)).toBe("tests (job abc12) · queued · CPU 91% · 12s in queue · cwd /tmp");
    expect(taskLine(queued, 112_000)).toContain("queued · CPU 91% · 12s in queue");
    expect(footerStatus([queued], 112_000)).toBe("bg: tests queued (12s; CPU 91%)");

    const running = { ...queued, status: "running" as const, startedAt: 112_000, queueReason: undefined };
    expect(header(running, 124_000)).toContain("running for 0:12 · waited 12s");
    expect(footerStatus([running], 124_000)).toBe("bg: tests 0:12 (waited 12s)");
    expect(header({ ...running, status: "done", endedAt: 130_000, exitCode: 0 }, 200_000)).toContain("exit 0 after 0:18 · waited 12s");
    expect(header({ ...queued, status: "killed", endedAt: 118_000 }, 200_000)).toContain("stopped · 18s in queue");
  });

  it("coarsens only live queue clocks at the specified boundaries", () => {
    const queued = task({ status: "queued", requestedAt: 100_000 });
    for (const [age, shown] of [[29, 29], [30, 30], [34, 30], [35, 35], [119, 115], [120, 120], [134, 120], [135, 135]]) {
      expect(liveQueueNow(queued, 100_000 + age * 1000)).toBe(100_000 + shown * 1000);
    }
    expect(liveQueueNow({ ...queued, requestedAt: undefined }, 99_000)).toBe(99_000);
    expect(liveQueueNow(queued, 99_000)).toBe(99_000);
    expect(liveQueueNow({ ...queued, status: "running" }, 134_000)).toBe(134_000);
    expect(footerStatus([queued], 134_000)).toContain("30s;");
    expect(header(queued, 134_000)).toContain("34s in queue");
    expect(header({ ...queued, status: "running", startedAt: 134_000 }, 135_000)).toContain("waited 34s");
    expect(header({ ...queued, status: "killed", endedAt: 134_000 }, 135_000)).toContain("34s in queue");
  });

  it("publishes optional admission metadata without changing task record version", () => {
    const old = taskRecord(task({ startedAt: 100_000 }));
    expect(old).toMatchObject({ version: 1, status: "running", startedAt: 100_000 });
    expect(old).not.toHaveProperty("requestedAt");
    expect(old).not.toHaveProperty("queueReason");

    const queued = task({ status: "queued", requestedAt: 100_000, queueReason: "CPU 91%" });
    expect(taskRecord(queued)).toMatchObject({ version: 1, status: "queued", startedAt: 0, requestedAt: 100_000, queueReason: "CPU 91%" });
    const started = taskRecord({ ...queued, status: "running", startedAt: 112_000 });
    expect(started).toMatchObject({ version: 1, status: "running", startedAt: 112_000, requestedAt: 100_000 });
    expect(started).not.toHaveProperty("queueReason");
  });

  it("marimo note only for marimo-pair commands", () => {
    expect(marimoNote("bash .agents/skills/marimo-pair/scripts/execute-code.sh --url x -c 1")).toMatch(/kernel/);
    expect(marimoNote("npm test")).toBeUndefined();
  });
});

describe("log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bg-log-"));
  const file = path.join(dir, "a.log");
  fs.writeFileSync(file, `\x1b[32mgreen\x1b[0m\n10%\r50%\r100%\nERROR one\nok\nerror two\n${"x".repeat(1000)}\n`);

  it("cleans lines", () => {
    expect(cleanLine("\x1b[1mbold\x1b[0m")).toBe("bold");
    expect(cleanLine("10%\r50%\r100%")).toBe("100%");
    expect(cleanLine("crlf\r")).toBe("crlf");
  });

  it("tail, head, grep", () => {
    expect(head(file, 2)).toEqual(["green", "100%"]);
    expect(tail(file, 2)[0]).toBe("error two");
    expect(tail(file, 1)[0]?.endsWith("…")).toBe(true);
    expect(grep(file, parsePattern("error"), 10)).toEqual(["ERROR one", "error two"]);
    expect(grep(file, parsePattern("/error/"), 10)).toEqual(["error two"]);
  });

  it("a log that only redraws one line with \\r still shows it; escapes from tput are stripped", () => {
    const f = path.join(dir, "cr.log");
    fs.writeFileSync(f, Array.from({ length: 60_000 }, (_, i) => `\r${i}%`).join(""));
    expect(tail(f, 3)).toEqual(["59999%"]);
    expect(cleanLine("\x1b(Bplain\x1b=")).toBe("plain");
  });

  it("follows a growing file", () => {
    const f = path.join(dir, "b.log");
    fs.writeFileSync(f, "one\ntw");
    const follower = new LogFollower(f);
    expect(follower.read()).toEqual(["one"]);
    fs.appendFileSync(f, "o\nthree");
    expect(follower.read()).toEqual(["two"]);
    expect(follower.flush()).toEqual(["three"]);
  });

  it("bounds output from the end", () => {
    const r = bounded(["aaaa", "bbbb", "cccc"], 10);
    expect(r).toEqual({ text: "bbbb\ncccc", dropped: 1 });
  });
});

describe("marimo servers", () => {
  it("finds the mode and the notebook in the usual spellings", () => {
    expect(marimoServer("marimo edit nb.py")).toEqual({ mode: "edit", file: "nb.py" });
    expect(marimoServer("uv run marimo edit --no-token --port 2719 notebooks/fit.py")).toEqual({ mode: "edit", file: "notebooks/fit.py" });
    expect(marimoServer("cd x && uvx marimo run app.py --headless")).toEqual({ mode: "run", file: "app.py" });
    expect(marimoServer("python -m marimo edit")).toEqual({ mode: "edit" });
    expect(marimoServer(".venv/bin/marimo -q edit 'a b.py'")?.mode).toBe("edit");
    expect(marimoServer("marimo export html nb.py")).toBeUndefined();
    expect(marimoServer("npm run dev")).toBeUndefined();
    expect(marimoName({ mode: "edit", file: "notebooks/fit.py" })).toBe("marimo fit.py");
    expect(marimoName({ mode: "edit" })).toBe("marimo edit");
  });
  it("is ready on marimo's URL line", () => {
    const re = parsePattern(MARIMO_READY);
    expect(re.test("        ➜  URL: http://localhost:2718?access_token=abc")).toBe(true);
    expect(re.test("        ➜  Network: http://192.168.1.2:2718")).toBe(false);
  });
});
