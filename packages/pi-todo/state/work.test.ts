import { describe, expect, it } from "vitest";
import { indexWorkHistory, lookupWork, parseWorkLink, recordWorkFact } from "./work.ts";

const entry = (customType: string, data: object) => ({ type: "custom", customType, data });

describe("work facts", () => {
	it("validates exact opaque links and keeps PiFi attribution separate", () => {
		for (const bad of ["bg:", "bg: a", "bg:a:b", "BG:a", "bg:a\n", "other:a", null]) expect(parseWorkLink(bad)).toBeUndefined();
		expect(parseWorkLink("pifi:session-1")).toEqual({ producer: "pifi", id: "session-1" });
		expect(lookupWork(new Map(), "pifi:session-1")).toBeUndefined();
	});

	it("indexes only known branch records without retaining private fields", () => {
		const history = indexWorkHistory([
			entry("pi-bg:task", { version: 1, id: "abcde", status: "running", kind: "service", ready: true, command: "secret" }),
			entry("subagents:run", { id: "abcde", status: "done", output: "secret" }),
			entry("pi-bg:task", { version: 2, id: "other", status: "done" }),
			entry("subagents:run", { id: "foreign", status: "done", sessionId: "elsewhere" }),
		], "session");
		expect(lookupWork(history, "bg:abcde")).toEqual({ sessionId: "session", producer: "bg", id: "abcde", status: "running", kind: "service", ready: true, source: "history", unconfirmed: true });
		expect(lookupWork(history, "subagent:abcde")).toEqual({ sessionId: "session", producer: "subagent", id: "abcde", status: "done", source: "history", unconfirmed: false });
		expect(lookupWork(history, "bg:abc")).toBeUndefined();
		expect(history.size).toBe(2);
	});

	it("confirms live events, rejects malformed and foreign facts, and never regresses terminal runs", () => {
		const old = indexWorkHistory([entry("subagents:run", { id: "one", status: "running" })], "s");
		const live = recordWorkFact(old, { sessionId: "s", producer: "subagent", id: "one", status: "running" }, "s");
		expect(lookupWork(old, "subagent:one")?.unconfirmed).toBe(true);
		expect(lookupWork(live, "subagent:one")).toMatchObject({ source: "live", unconfirmed: false });
		const done = recordWorkFact(live, { sessionId: "s", producer: "subagent", id: "one", status: "failed" }, "s");
		for (const fact of [
			{ sessionId: "s", producer: "subagent", id: "one", status: "running" },
			{ sessionId: "other", producer: "subagent", id: "one", status: "done" },
			{ sessionId: "s", producer: "bg", id: "x", status: "running", ready: "yes" },
			{ sessionId: "s", producer: "bg", id: "x", status: "unknown" },
		]) expect(recordWorkFact(done, fact, "s")).toBe(done);
		expect(lookupWork(done, "subagent:one")?.status).toBe("failed");
		const copy = lookupWork(done, "subagent:one")!;
		copy.status = "done";
		expect(lookupWork(done, "subagent:one")?.status).toBe("failed");
	});

	it("retains terminal history over out-of-order duplicate starts", () => {
		const index = indexWorkHistory([
			entry("pi-bg:task", { version: 1, id: "run", status: "done", exitCode: 0 }),
			entry("pi-bg:task", { version: 1, id: "run", status: "running" }),
		], "s");
		expect(lookupWork(index, "bg:run")).toMatchObject({ status: "done", exitCode: 0, unconfirmed: false });
	});
});
