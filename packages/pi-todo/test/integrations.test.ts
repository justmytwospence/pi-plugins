import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import register from "../index.ts";
import type { Seed } from "../state/plan.ts";
import type { TaskDetails } from "../tool/types.ts";
import { createMockCtx, createMockPi, makeUserMessage } from "./fixtures.ts";

function harness() {
	const handlers = new Map<string, (data: unknown) => void>();
	const events = { on: (name: string, handler: (data: unknown) => void) => handlers.set(name, handler) };
	const { pi, captured } = createMockPi({ events: events as unknown as ExtensionAPI["events"] });
	register(pi);
	const branch: SessionEntry[] = [];
	const ctx = createMockCtx({ branch });
	const fire = async (name: string, data: unknown, context = ctx) => captured.events.get(name)?.[0]?.(data, context);
	const emit = (name: string, data: unknown) => handlers.get(name)?.(data);
	const call = (input: Record<string, unknown>) => captured.tools.get("todo")!.execute("local", input as never, undefined, undefined, ctx as never);
	const snapshot = vi.fn();
	const query = () => emit("execution:query:v1", { sessionId: "test-session", reply: snapshot });
	return { pi, branch, ctx, fire, emit, call, snapshot, query };
}

const plan = "# Schedule jobs\n\n## Steps\n1. Persist schedules\n2. Run schedules\n\n## Verification\nRun the recovery tests.";

describe("optional execution integrations", () => {
	it("adopts a seed only after the handoff commits it to the branch", async () => {
		const h = harness();
		await h.fire("session_start", { reason: "new" });
		let seed: Seed | undefined;
		const propose = () => h.emit("execution:plan:v1", { sessionId: "test-session", plan, planFile: "/plan", reply: (value: Seed) => { seed = value; } });
		propose();
		expect(seed?.brief).toContain("#1 Persist schedules");
		await h.fire("turn_start", {});
		h.query();
		expect(h.snapshot).toHaveBeenLastCalledWith(expect.objectContaining({ items: [] }));
		propose();
		h.branch.push({ id: "seed", parentId: null, timestamp: new Date().toISOString(), ...seed!.entry });
		await h.fire("turn_start", {});
		const result = await h.call({ action: "apply", items: [{ id: 1, status: "completed" }] });
		expect((result.details as TaskDetails).tasks[0]).toMatchObject({ id: 1, status: "completed" });
	});

	it("observes exact same-session work without accepting it or creating another wake", async () => {
		const h = harness();
		await h.fire("session_start", { reason: "new" });
		await h.call({ action: "apply", items: [{ subject: "Run tests", links: ["bg:run51"] }] });
		const event = { producer: "bg", id: "run51", kind: "job", status: "failed" };
		h.emit("execution:work:v1", { ...event, sessionId: "another" });
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
		h.emit("execution:work:v1", { ...event, sessionId: "test-session" });
		h.emit("execution:work:v1", { ...event, sessionId: "test-session" });
		h.emit("execution:work:v1", { ...event, status: "running", sessionId: "test-session" });
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
		h.query();
		expect(h.snapshot).toHaveBeenLastCalledWith(expect.objectContaining({ items: [expect.objectContaining({ id: 1, status: "failed" })] }));
		const failed = await h.call({ action: "apply", items: [{ id: 1, status: "completed", evidence: "The run exited" }] });
		expect((failed.details as TaskDetails).error).toBeTruthy();
		expect(h.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("injects a bounded checkpoint after compaction and keeps it anchored", async () => {
		const h = harness();
		await h.fire("session_start", { reason: "new" });
		const result = await h.call({ action: "apply", goal: "Schedule jobs", items: [{ subject: "Run tests" }] });
		h.branch.push({ id: "todo", parentId: null, timestamp: new Date().toISOString(), type: "message", message: { ...result, role: "toolResult", toolName: "todo", toolCallId: "local", isError: false, timestamp: Date.now() } } as SessionEntry);
		await h.fire("session_compact", { willRetry: true });
		const first = makeUserMessage("Continue");
		const next = makeUserMessage("Then finish");
		const context = (messages: unknown[]) => h.fire("context", { messages }) as Promise<{ messages: unknown[] }>;
		const a = await context([first]);
		const b = await context([first, next]);
		expect(a.messages).toHaveLength(2);
		expect(a.messages[1]).toMatchObject({ content: expect.stringContaining("Actionable: #1 Run tests") });
		expect(b.messages).toEqual([...a.messages, next]);
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
	});
});
