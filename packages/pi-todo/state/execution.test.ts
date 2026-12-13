import { describe, expect, it } from "vitest";
import { applyExecution } from "./execution.ts";
import { applyTaskMutation } from "./state-reducer.ts";
import { EMPTY_STATE } from "./state.ts";

const identity = { id: "objective", sessionId: "session" };
const apply = (state: typeof EMPTY_STATE, input: Parameters<typeof applyExecution>[1]) => applyExecution(state, input, identity);

describe("atomic execution", () => {
	it("assigns ordered IDs and validates readiness in the final draft", () => {
		const initial = apply(EMPTY_STATE, { goal: "Ship", items: [{ subject: "One" }, { subject: "Two", after: [1] }] });
		expect(initial.op).toEqual({ kind: "apply", created: [1, 2], changed: [] });
		for (const items of [
			[{ id: 2, status: "in_progress" as const }, { id: 1, status: "completed" as const }],
			[{ id: 1, status: "completed" as const }, { id: 2, status: "in_progress" as const }],
		]) expect(apply(initial.state, { items }).op.kind).toBe("apply");
		const bad = apply(initial.state, { items: [{ id: 2, status: "in_progress" }] });
		expect(bad.op.kind).toBe("error");
		expect(bad.state).toBe(initial.state);
	});

	it("rolls back allocation on malformed items, cycles and duplicate patches", () => {
		const initial = apply(EMPTY_STATE, { items: [{ subject: "One" }, { subject: "Two", after: [1] }] }).state;
		for (const items of [
			[{ subject: "Three" }, { id: 1, after: [2] }],
			[{ subject: "Three" }, { id: 1 }, { id: 1, subject: "x" }],
			[{ subject: "Three" }, { subject: " " }],
			[{ subject: "Three", after: [4] }],
		]) {
			const result = apply(initial, { items });
			expect(result.op.kind).toBe("error");
			expect(result.state).toBe(initial);
			expect(result.state.nextId).toBe(3);
		}
	});

	it("adopts legacy work, preserves criteria, and requires supersession", () => {
		const legacy = { tasks: [{ id: 4, subject: "Legacy", status: "pending" as const }], nextId: 5 };
		const adopted = apply(legacy, { criteria: [" verified ", "verified"], note: " decision " });
		expect(adopted.state.execution).toMatchObject({ goal: "Legacy", criteria: ["verified"], notes: ["decision"] });
		expect(apply(adopted.state, { goal: "New", items: [{ subject: "Next" }] }).op).toEqual({ kind: "error", message: "Open work remains; update it or supply a supersession reason." });
		const replacement = apply(adopted.state, { goal: "New", supersede: "Changed scope", items: [{ subject: "Next" }] });
		expect(replacement.state.tasks.map((t) => t.id)).toEqual([5]);
		expect(replacement.state.execution?.supersededBecause).toBe("Changed scope");
	});

	it("handles blocking, deleted prerequisites, and one-way completion", () => {
		let state = apply(EMPTY_STATE, { items: [{ subject: "A", status: "in_progress" }, { subject: "B", after: [1] }] }).state;
		state = apply(state, { items: [{ id: 1, blocked: "Waiting" }] }).state;
		expect(state.tasks[0].status).toBe("pending");
		expect(apply(state, { items: [{ id: 1, status: "completed" }] }).op.kind).toBe("error");
		state = apply(state, { items: [{ id: 1, status: "deleted", evidence: "Dropped" }, { id: 2, status: "completed" }] }).state;
		expect(state.tasks[1].status).toBe("completed");
		expect(apply(state, { items: [{ id: 2, status: "pending" }] }).op.kind).toBe("error");
	});

	it("guards linked completions and adopts inherited work without mutating it", () => {
		const original = apply(EMPTY_STATE, { items: [{ subject: "A", links: ["bg:job"] }] }).state;
		const running = { ...identity, lookup: () => "delegated" };
		expect(applyExecution(original, { items: [{ id: 1, status: "completed", evidence: "reviewed" }] }, running).op.kind).toBe("error");
		expect(applyTaskMutation(original, "update", { id: 1, status: "completed" }, running).op.kind).toBe("error");
		expect(applyExecution(original, { items: [{ id: 1, status: "completed", links: [], evidence: "detached after review" }] }, running).op.kind).toBe("apply");
		const adopted = applyExecution(original, { note: "Adopted" }, { id: "child", sessionId: "child" });
		expect(adopted.state.execution?.originSession).toBe("child");
		expect(adopted.state.tasks[0].links).toBeUndefined();
		expect(original.tasks[0].links).toEqual(["bg:job"]);
		expect(apply(original, { items: [{ id: 1, links: ["nonsense"] }] }).op.kind).toBe("error");
	});

	it("rejects invalid input and enforces v2 readiness for legacy updates", () => {
		const state = apply(EMPTY_STATE, { items: [{ subject: "A" }, { subject: "B", after: [1] }] }).state;
		for (const input of [{ items: [{ id: 1, surprise: true }] }, { items: null }, { subject: "legacy", note: "x" }, { items: [{ subject: "x", after: [0] }] }, {}]) {
			expect(apply(state, input as never).op.kind).toBe("error");
		}
		expect(applyTaskMutation(state, "update", { id: 2, status: "in_progress" }).op.kind).toBe("error");
		expect(applyTaskMutation(state, "create", { subject: "C" }).state.execution).toEqual(state.execution);
	});
});
