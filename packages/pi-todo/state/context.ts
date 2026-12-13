import type { TaskState } from "./state.ts";

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Project only intact, versioned mutation receipts; leave stored messages untouched. */
export function projectReceipts<T>(messages: readonly T[]): T[] {
	return messages.map((message) => {
		if (!record(message) || message.role !== "toolResult" || message.toolName !== "todo" || message.isError === true || !record(message.details)) return message;
		const details = message.details;
		if (details.error || !["create", "update", "delete", "clear", "apply"].includes(details.action as string) || !record(details.receipt) || details.receipt.version !== 2 || typeof details.receipt.text !== "string" || details.receipt.text.includes("\n") || !Array.isArray(message.content) || message.content.length !== 1) return message;
		const part = message.content[0];
		if (!record(part) || part.type !== "text" || typeof part.text !== "string") return message;
		const prefix = `${details.receipt.text}\n\nTodo list (`;
		if (!part.text.startsWith(prefix)) return message;
		return { ...message, content: [{ ...part, text: details.receipt.text }] } as T;
	});
}

/** Facts are already local, factual summaries, never instructions from workers. */
export interface CheckpointFacts { unreviewed?: readonly number[]; actionable?: readonly number[] }
export function checkpoint(state: TaskState, facts: CheckpointFacts = {}): string | undefined {
	const execution = (state as TaskState & { execution?: { goal: string; criteria: string[]; notes: string[] } }).execution;
	const open = state.tasks.filter((t) => t.status === "pending" || t.status === "in_progress");
	if (!open.length) return;
	const openIds = new Set(open.map((t) => t.id));
	const ready = open.filter((t) => !t.blocked && !(t.blockedBy ?? []).some((id) => openIds.has(id)) && (facts.actionable?.includes(t.id) ?? true));
	const lines: string[] = [];
	const clean = (s: string) => s.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim();
	const add = (label: string, values: string[]) => {
		if (!values.length) return;
		let used = 0;
		let line = `${label}: `;
		for (const value of values) {
			const next = (used ? "; " : "") + clean(value);
			if (lines.join("\n").length + line.length + next.length > 1050) break;
			line += next; used++;
		}
		if (used < values.length) line += `${used ? "; " : ""}+${values.length - used} omitted`;
		lines.push(line);
	};
	add("Goal", execution ? [execution.goal] : []);
	add("Criteria", execution?.criteria ?? []);
	add("Open", open.map((t) => `#${t.id}`));
	add("Actionable", ready.map((t) => `#${t.id} ${t.subject}`));
	add("Blockers", open.filter((t) => t.blocked).map((t) => `#${t.id} ${t.blocked}`));
	add("Unreviewed", (facts.unreviewed ?? []).map((id) => `#${id}`));
	add("Evidence", state.tasks.filter((t) => t.evidence).map((t) => `#${t.id} ${t.evidence}`));
	add("Decisions", execution?.notes ?? []);
	const result = `Todo checkpoint (use todo list for details)\n${lines.join("\n")}`;
	return result.slice(0, 1200);
}

export interface CheckpointAnchor { text: string; count: number; ts: number | undefined; timestamp: number }
const stamp = (message: unknown): number | undefined => record(message) && typeof message.timestamp === "number" ? message.timestamp : undefined;
/** Pending is created by the caller only after an actual recovery boundary. */
export function placeCheckpoint<T>(messages: readonly T[], anchors: readonly CheckpointAnchor[], pending?: { text: string; timestamp: number }): { messages: T[]; anchors: CheckpointAnchor[] } {
	const valid = anchors.filter((a) => Number.isSafeInteger(a.count) && a.count >= 0 && a.count <= messages.length && (a.count === 0 || stamp(messages[a.count - 1]) === a.ts));
	if (pending?.text) valid.push({ text: pending.text, timestamp: pending.timestamp, count: messages.length, ts: stamp(messages.at(-1)) });
	const out: T[] = [];
	for (let i = 0; i <= messages.length; i++) {
		for (const a of valid) if (a.count === i) out.push({ role: "custom", customType: "pi-todo:checkpoint:v2", content: a.text, display: false, timestamp: a.timestamp } as T);
		if (i < messages.length) out.push(messages[i]!);
	}
	return { messages: out, anchors: valid };
}
