import type { TaskDetails } from "../tool/types.ts";
import type { TaskState } from "./state.ts";

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
const positive = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;

/** Validate the complete persisted snapshot before accepting it. */
export function isTaskDetails(value: unknown): value is TaskDetails {
	if (!object(value) || !Array.isArray(value.tasks) || !positive(value.nextId)) return false;
	const ids = new Set<number>();
	for (const t of value.tasks) {
		if (!object(t) || !positive(t.id) || ids.has(t.id as number) || typeof t.subject !== "string" || !["pending", "in_progress", "completed", "deleted"].includes(t.status as string)) return false;
		ids.add(t.id as number);
		if ((t.id as number) >= (value.nextId as number)) return false;
		for (const key of ["description", "activeForm", "owner", "blocked", "evidence"]) if (t[key] !== undefined && typeof t[key] !== "string") return false;
		if (t.blockedBy !== undefined && (!Array.isArray(t.blockedBy) || !t.blockedBy.every(positive))) return false;
		if (t.links !== undefined && !strings(t.links)) return false;
		if (t.metadata !== undefined && !object(t.metadata)) return false;
	}
	if (value.execution !== undefined) {
		const e = value.execution;
		if (!object(e) || e.version !== 2 || typeof e.id !== "string" || !e.id || typeof e.goal !== "string" || !e.goal || !strings(e.criteria) || !strings(e.notes) || (e.source !== "agent" && e.source !== "plan") || typeof e.originSession !== "string" || !e.originSession) return false;
		for (const key of ["planFile", "planKey", "supersededBecause"]) if (e[key] !== undefined && typeof e[key] !== "string") return false;
	}
	return true;
}

/** A fork may show inherited work, but must not treat its links as live. */
export function isInherited(state: TaskState, sessionId: string): boolean {
	const execution = (state as TaskState & { execution?: { originSession: string } }).execution;
	return !!execution && execution.originSession !== sessionId;
}

/** Last valid successful snapshot on this branch; never aliases session data. */
export function replayFromBranch(ctx: { sessionManager: { getBranch(): Iterable<unknown> } }): TaskState {
	let result: TaskState = { tasks: [], nextId: 1 };
	for (const raw of ctx.sessionManager.getBranch()) {
		if (!object(raw)) continue;
		let data: unknown;
		if (raw.type === "custom" && raw.customType === "pi-todo:seed:v2") data = raw.data;
		else if (raw.type === "message" && object(raw.message) && raw.message.role === "toolResult" && raw.message.toolName === "todo" && raw.message.isError !== true) data = raw.message.details;
		if (!isTaskDetails(data) || data.error) continue;
		result = structuredClone({ tasks: data.tasks, nextId: data.nextId, ...(data.execution ? { execution: data.execution } : {}) }) as TaskState;
	}
	return result;
}
