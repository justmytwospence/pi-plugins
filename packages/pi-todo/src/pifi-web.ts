/**
 * Web views for PiFi (pifi.web-command.v1): when PiFi's web app runs `/todos`, it asks here first
 * and shows the returned view. Copied per package; nothing imports across package directories.
 */
import { executionView, type WorkLookup } from "../state/selectors.ts";
import type { TaskState } from "../state/state.ts";
import type { Task } from "../tool/types.ts";

export const WEB_COMMAND_CHANNEL = "pifi.web-command.v1";
export type WebNode = Record<string, unknown> & { t: string };
export interface WebAction { label: string; command: string; tone?: "default" | "primary" | "danger" }
export interface WebView { title: string; body: WebNode; actions?: WebAction[] }
interface Req { version: 1; name: string; args: string; probe: boolean; ctx?: any; accept?: boolean; view?: WebView | Promise<WebView> }

export const text = (value: string): WebNode => ({ t: "text", text: value });
export const table = (columns: string[], rows: string[][]): WebNode => ({ t: "table", columns, rows });
export const section = (title: string | undefined, children: WebNode[], collapsible = false): WebNode => ({ t: "section", ...(title ? { title } : {}), ...(collapsible ? { collapsible: true } : {}), children });

/** PiFi accepts at most this many actions on a view. */
const MAX_ACTIONS = 30;
const ALL: WebAction = { label: "All todos", command: "/todos" };

/**
 * A short fingerprint of what a view showed of a task. An action carries it, so one tapped on an
 * old view cannot change a task that has moved on since (`clear` also reuses IDs).
 */
export function taskTag(task: Pick<Task, "id" | "status" | "subject">): string {
	let hash = 0x811c9dc5;
	for (const c of `${task.id}\0${task.status}\0${task.subject}`) hash = Math.imul(hash ^ c.codePointAt(0)!, 0x01000193);
	return `@${(hash >>> 0).toString(36)}`;
}

/** The list, with a way into each task. `inherited` work is a reference: readable, not editable. */
export function todoListView(state: TaskState, inherited: boolean, lookup?: WorkLookup): WebView {
	const rows = executionView(state, lookup);
	const objective = state.execution;
	const children: WebNode[] = [];
	if (inherited) children.push(text("Inherited reference (read only)."));
	if (objective) children.push(text(`Objective: ${objective.goal}`));
	for (const criterion of objective?.criteria ?? []) children.push(text(`Acceptance: ${criterion}`));
	for (const note of objective?.notes ?? []) children.push(text(`Decision: ${note}`));
	children.push(rows.length
		? table(["ID", "Status", "Task", "Waiting on"], rows.map(({ task, status, waiting }) => [
			`#${task.id}`, status, task.subject, task.blocked ?? waiting.map((id) => `#${id}`).join(", "),
		]))
		: text("No todos yet."));
	// Open work first: it is what gets updated.
	const ordered = [...rows.filter((r) => r.status !== "done"), ...rows.filter((r) => r.status === "done")];
	const actions = ordered.slice(0, MAX_ACTIONS).map(({ task }) => ({ label: `#${task.id} ${task.subject}`.slice(0, 80), command: `/todos show ${task.id}` }));
	return { title: "Todos", body: section(undefined, children), actions };
}

/** One task with what can be done to it now. */
export function todoItemView(state: TaskState, id: number, inherited: boolean, lookup?: WorkLookup): WebView {
	const row = executionView(state, lookup).find((r) => r.task.id === id);
	if (!row) return { title: "Todos", body: text(`Todo #${id} is no longer on the list.`), actions: [ALL] };
	const { task, status, waiting } = row;
	const facts = [
		task.subject,
		`Status: ${status}`,
		task.description,
		task.blocked ? `Blocker: ${task.blocked}` : undefined,
		waiting.length ? `Waiting on: ${waiting.map((w) => `#${w}`).join(", ")}` : undefined,
		task.evidence ? `Evidence: ${task.evidence}` : undefined,
		task.links?.length ? `Links: ${task.links.join(", ")}` : undefined,
		inherited ? "Inherited reference (read only)." : undefined,
	].filter((x): x is string => !!x);
	const tag = taskTag(task);
	const act = (label: string, verb: string, tone?: WebAction["tone"]): WebAction => ({ label, command: `/todos ${verb} ${task.id} ${tag}`, ...(tone ? { tone } : {}) });
	const actions = inherited ? [] : [
		...(task.status === "pending" ? [act("Start", "start", "primary")] : []),
		...(task.status === "in_progress" ? [act("Pause", "pause")] : []),
		...(task.status !== "completed" ? [act("Done", "done", "primary")] : []),
		act("Edit", "edit"),
		act("Delete", "delete", "danger"),
	];
	return { title: `Todo #${task.id}`, body: section(undefined, facts.map(text)), actions: [...actions, ALL] };
}

export function onWebCommand(
	pi: any,
	names: string[],
	accepts: (name: string, args: string) => boolean,
	build: (name: string, args: string, ctx: any) => WebView | Promise<WebView>,
): void {
	pi.events?.on?.(WEB_COMMAND_CHANNEL, (data: unknown) => {
		const req = data as Req;
		if (req?.version !== 1 || !names.includes(req.name)) return;
		const args = String(req.args ?? "").trim();
		if (!accepts(req.name, args)) return;
		if (req.probe) { req.accept = true; return; }
		try { req.view = Promise.resolve(build(req.name, args, req.ctx)); } catch (e) { req.view = Promise.reject(e); }
	});
}
