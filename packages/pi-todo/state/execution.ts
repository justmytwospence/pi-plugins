import type { Change, Execution, Task, TaskMutationParams, TaskStatus } from "../tool/types.ts";
import { isTransitionValid } from "./invariants.ts";
import type { ApplyResult } from "./state-reducer.ts";
import type { TaskState } from "./state.ts";
import { detectCycle } from "./task-graph.ts";
import { parseWorkLink } from "./work.ts";

export interface ExecutionIdentity { id: string; sessionId: string; lookup?: (link: string) => string }

export function linkedCompletionError(before: Task | undefined, after: Task, lookup?: (link: string) => string): string | undefined {
	if (after.status !== "completed" || before?.status === "completed") return undefined;
	const links = after.links ?? [];
	if ((links.length || (before?.links ?? []).some((link) => !links.includes(link))) && !after.evidence?.trim()) return `#${after.id} requires evidence to complete linked work`;
	for (const link of links) {
		const status = lookup?.(link);
		if (status === "delegated" || status === "failed" || status === "running" || status === "queued") return `#${after.id} has unresolved work: ${link}`;
	}
	return undefined;
}

const statuses = new Set<TaskStatus>(["pending", "in_progress", "completed", "deleted"]);
const changeKeys = new Set(["id", "subject", "status", "after", "blocked", "evidence", "links"]);
const batchKeys = new Set(["action", "goal", "criteria", "items", "note", "supersede"]);
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function label(value: unknown, name: string, max: number, allowEmpty = false): string {
	if (typeof value !== "string") throw new Error(`${name} must be a string`);
	const text = value.trim();
	if ((!text && !allowEmpty) || text.length > max) throw new Error(`${name} must be ${allowEmpty ? "at most" : "1–"} ${max} characters`);
	return text;
}

/** Validate readiness against the final graph, including legacy mutations to v2 state. */
export function executionReadinessError(tasks: readonly Task[], previous: readonly Task[] = []): string | undefined {
	for (const task of tasks) {
		if (task.status !== "in_progress" && !(task.status === "completed" && previous.find((t) => t.id === task.id)?.status !== "completed")) continue;
		if (task.blocked) return `#${task.id} is blocked`;
		for (const id of task.blockedBy ?? []) {
			const dep = tasks.find((t) => t.id === id);
			if (!dep || (dep.status !== "completed" && dep.status !== "deleted")) return `#${task.id} is waiting on #${id}`;
		}
	}
	return undefined;
}

/** Apply a complete transaction to a private draft; failures return the original state. */
export function applyExecution(state: TaskState, input: TaskMutationParams, identity: ExecutionIdentity): ApplyResult {
	try {
		if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("apply requires an object");
		for (const key of Object.keys(input)) if (!batchKeys.has(key)) throw new Error(`apply cannot use ${key}`);
		if (input.action !== undefined && input.action !== "apply") throw new Error("invalid action for apply");
		if (!identity || typeof identity.id !== "string" || !identity.id.trim() || typeof identity.sessionId !== "string" || !identity.sessionId.trim()) throw new Error("apply requires objective identity");
		const goal = input.goal === undefined ? undefined : label(input.goal, "goal", 200);
		const note = input.note === undefined ? undefined : label(input.note, "note", 400);
		const reason = input.supersede === undefined ? undefined : label(input.supersede, "supersede", 400);
		if (reason && !goal) throw new Error("supersede requires a goal");
		if (input.criteria !== undefined && (!Array.isArray(input.criteria) || input.criteria.length > 12)) throw new Error("criteria must contain at most 12 entries");
		const criteria = (input.criteria ?? []).map((c) => label(c, "criterion", 400));
		if (input.items !== undefined && (!Array.isArray(input.items) || input.items.length > 32)) throw new Error("items must contain at most 32 changes");
		const items = input.items ?? [];
		if (!goal && !note && !criteria.length && !items.length) throw new Error("empty transaction");
		const open = state.tasks.some((t) => t.status === "pending" || t.status === "in_progress");
		const currentGoal = state.execution?.goal ?? (open ? state.tasks.find((t) => t.status !== "deleted")?.subject : undefined);
		const replace = !!goal && !!currentGoal && (goal !== currentGoal || (!open && items.length > 0));
		if (replace && open && !reason) throw new Error("Open work remains; update it or supply a supersession reason.");
		if (goal && (!currentGoal || replace) && !items.length) throw new Error("a new goal requires initial items");
		const inherited = !!state.execution && state.execution.originSession !== identity.sessionId;
		let tasks = replace || (goal && !open && !state.execution) ? [] : state.tasks.map((t) => {
			const copy = { ...t };
			if (inherited) delete copy.links;
			return copy;
		});
		let nextId = state.nextId;
		const execution: Execution = !state.execution || replace ? {
			version: 2 as const, id: identity.id, goal: goal ?? currentGoal ?? "", criteria: [] as string[], notes: [] as string[], source: "agent" as const, originSession: identity.sessionId,
		} : { ...state.execution, criteria: [...state.execution.criteria], notes: [...state.execution.notes], originSession: identity.sessionId };
		if (replace && reason) execution.supersededBecause = reason;
		const created: number[] = [];
		const changed: number[] = [];
		const patched = new Set<number>();
		for (const raw of items) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("each item must be an object");
			for (const key of Object.keys(raw)) if (!changeKeys.has(key)) throw new Error(`unknown item field: ${key}`);
			const item: Change = raw;
			if (item.id !== undefined && !positiveId(item.id)) throw new Error("item id must be a positive integer");
			if (item.status !== undefined && !statuses.has(item.status)) throw new Error("invalid status");
			if (item.after !== undefined && (!Array.isArray(item.after) || item.after.some((id) => !positiveId(id)))) throw new Error("after must contain positive integer IDs");
			if (item.links !== undefined && (!Array.isArray(item.links) || item.links.length > 8)) throw new Error("links must contain at most 8 entries");
			const subject = item.subject === undefined ? undefined : label(item.subject, "subject", 200);
			const blocked = item.blocked === undefined ? undefined : label(item.blocked, "blocked", 400, true);
			const evidence = item.evidence === undefined ? undefined : label(item.evidence, "evidence", 400);
			const links = item.links?.map((link) => {
				const value = label(link, "link", 400);
				if (!parseWorkLink(value)) throw new Error(`invalid work link: ${value}`);
				return value;
			});
			let task: Task;
			if (item.id === undefined) {
				if (!subject) throw new Error("subject required for a new item");
				task = { id: nextId++, subject, status: "pending" };
				created.push(task.id);
				tasks.push(task);
			} else {
				if (patched.has(item.id)) throw new Error(`duplicate patch #${item.id}`);
				patched.add(item.id);
				const found = tasks.find((t) => t.id === item.id);
				if (!found || found.status === "deleted") throw new Error(`#${item.id} not found or deleted`);
				if (Object.keys(item).length === 1) throw new Error(`empty patch #${item.id}`);
				task = found;
				changed.push(task.id);
			}
			if (item.status !== undefined && !isTransitionValid(task.status, item.status)) throw new Error(`illegal transition ${task.status} → ${item.status}`);
			if (item.status === "deleted" && !evidence) throw new Error("deleting an item requires evidence");
			if (subject !== undefined) task.subject = subject;
			if (item.status !== undefined) task.status = item.status;
			if (item.after !== undefined) {
				for (const dep of item.after) {
					const prerequisite = tasks.find((t) => t.id === dep);
					if (dep === task.id || !prerequisite || prerequisite.status === "deleted") throw new Error(`invalid prerequisite #${dep} for #${task.id}`);
				}
				task.blockedBy = [...new Set(item.after)];
			}
			if (blocked !== undefined) { if (blocked) task.blocked = blocked; else delete task.blocked; }
			if (evidence !== undefined) task.evidence = evidence;
			if (links !== undefined) task.links = links;
			if (blocked && task.status === "in_progress" && item.status !== "in_progress") task.status = "pending";
		}
		if (!execution.goal) execution.goal = tasks.find((t) => t.status !== "deleted")?.subject ?? "";
		if (!execution.goal) throw new Error("an objective requires a goal or item");
		for (const criterion of criteria) if (!execution.criteria.includes(criterion)) execution.criteria.push(criterion);
		if (execution.criteria.length > 12) throw new Error("objective may have at most 12 criteria");
		if (note) execution.notes = [...execution.notes.filter((n) => n !== note), note].slice(-4);
		if (detectCycle(tasks, -1, [])) throw new Error("prerequisites would create a cycle");
		for (const task of tasks) {
			const before = state.tasks.find((t) => t.id === task.id);
			const linked = linkedCompletionError(inherited && before ? { ...before, links: undefined } : before, task, identity.lookup);
			if (linked) throw new Error(linked);
		}
		const readiness = executionReadinessError(tasks, state.tasks);
		if (readiness) throw new Error(readiness);
		return { state: { ...state, tasks, nextId, execution }, op: { kind: "apply", created, changed } };
	} catch (error) {
		return { state, op: { kind: "error", message: error instanceof Error ? error.message : "invalid transaction" } };
	}
}
