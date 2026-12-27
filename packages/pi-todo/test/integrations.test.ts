import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import register from "../index.ts";
import type { Seed } from "../state/plan.ts";
import { replayFromBranch } from "../state/replay.ts";
import { getState, replaceState } from "../state/store.ts";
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

describe("/todos from PiFi", () => {
	const setup = async () => {
		const bus = new Map<string, Array<(data: unknown) => void>>();
		const events = {
			on: (name: string, handler: (data: unknown) => void) => bus.set(name, [...(bus.get(name) ?? []), handler]),
			emit: (name: string, data: unknown) => { for (const handler of bus.get(name) ?? []) handler(data); },
		};
		const { pi, captured } = createMockPi({ events: events as unknown as ExtensionAPI["events"] });
		register(pi);
		const branch: SessionEntry[] = [];
		vi.mocked(pi.appendEntry).mockImplementation((customType, data) => {
			branch.push({ id: String(branch.length), parentId: null, timestamp: new Date().toISOString(), type: "custom", customType, data: structuredClone(data) });
		});
		const ctx = createMockCtx({ branch, hasUI: true });
		const ui = ctx.ui as unknown as { notify: ReturnType<typeof vi.fn>; confirm: unknown; editor: unknown; input: unknown };
		const fire = async (name: string, data: unknown) => { for (const handler of captured.events.get(name) ?? []) await handler(data, ctx); };
		await fire("session_start", { reason: "new" });
		const call = (input: Record<string, unknown>) => captured.tools.get("todo")!.execute("local", input as never, undefined, undefined, ctx as never);
		const command = (args: string) => captured.commands.get("todos")!.handler(args, ctx);
		const view = async (args: string) => {
			const req: any = { version: 1, name: "todos", args, probe: false, ctx };
			events.emit("pifi.web-command.v1", req);
			return req.view;
		};
		const accepts = (args: string) => {
			const req: any = { version: 1, name: "todos", args, probe: true };
			events.emit("pifi.web-command.v1", req);
			return req.accept === true;
		};
		const action = async (id: number, label: string) => {
			const found = (await view(`show ${id}`)).actions.find((a: { label: string }) => a.label === label);
			return String(found.command).replace("/todos ", "");
		};
		const tasks = () => replayFromBranch(ctx as never).tasks;
		return { pi, ui, ctx, branch, fire, call, command, view, accepts, action, tasks, note: () => ui.notify.mock.calls.at(-1)?.[0] };
	};

	it("claims the list and one task, never an update", async () => {
		const h = await setup();
		expect([h.accepts(""), h.accepts("show 1")]).toEqual([true, true]);
		for (const args of ["start 1", "done 1 @abc", "delete 1", "edit 1"]) expect(h.accepts(args)).toBe(false);
	});

	it.each(["legacy", "execution"])("updates %s todos through the reducer and saves them for replay", async (kind) => {
		const h = await setup();
		if (kind === "legacy") await h.call({ action: "create", subject: "Write tests" });
		else await h.call({ action: "apply", goal: "Ship", items: [{ subject: "Write tests" }] });
		expect((await h.view("")).actions).toEqual([{ label: "#1 Write tests", command: "/todos show 1" }]);
		await h.command(await h.action(1, "Start"));
		expect(h.tasks()[0]).toMatchObject({ status: "in_progress" });
		h.ui.editor = async (_title: string, prefill: string) => `${prefill} first`;
		await h.command(await h.action(1, "Edit"));
		expect(h.tasks()[0]).toMatchObject({ subject: "Write tests first" });
		await h.command(await h.action(1, "Done"));
		expect(h.tasks()[0]).toMatchObject({ status: "completed" });
		expect((await h.view("show 1")).actions.map((a: { label: string }) => a.label)).toEqual(["Edit", "Delete", "All todos"]);
	});

	it("refuses a stale view, and deletes only after a yes", async () => {
		const h = await setup();
		await h.call({ action: "create", subject: "Old" });
		const stale = await h.action(1, "Done");
		await h.call({ action: "update", id: 1, status: "in_progress" });
		await h.command(stale);
		expect(h.note()).toBe("Todo #1 changed since it was shown; open it again.");
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
		h.ui.confirm = async () => false;
		await h.command("delete 1");
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
		h.ui.confirm = async () => true;
		await h.command("delete 1");
		expect(h.tasks()[0]).toMatchObject({ status: "deleted" });
		await h.command("start 1");
		expect(h.note()).toBe("Todo #1 is no longer on the list.");
	});

	it("re-reads the task after a question", async () => {
		const h = await setup();
		await h.call({ action: "create", subject: "Old" });
		h.ui.confirm = async () => { await h.call({ action: "clear" }); await h.call({ action: "create", subject: "New" }); return true; };
		await h.command(await h.action(1, "Delete"));
		expect(h.note()).toBe("Todo #1 changed since it was shown; open it again.");
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
	});

	it("waits while the agent's own todo result is unsaved", async () => {
		const h = await setup();
		await h.call({ action: "create", subject: "Busy" });
		await h.fire("tool_execution_start", { toolName: "todo" });
		await h.command("start 1");
		expect(h.note()).toBe("The agent is updating todos; try again in a moment.");
		await h.fire("turn_end", {});
		await h.command("start 1");
		expect(h.tasks()[0]).toMatchObject({ status: "in_progress" });
	});

	it("keeps inherited work read only", async () => {
		const h = await setup();
		await h.call({ action: "apply", goal: "Ship", items: [{ subject: "Theirs" }] });
		const state = getState("test-session");
		replaceState("test-session", { ...state, execution: { ...state.execution!, originSession: "parent" } });
		expect((await h.view("show 1")).actions.map((a: { label: string }) => a.label)).toEqual(["All todos"]);
		await h.command("done 1");
		expect(h.note()).toBe("Inherited todos are read only until the agent takes them up.");
	});
});
