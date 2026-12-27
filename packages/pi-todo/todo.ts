/**
 * todo tool + /todos command — thin registration shell.
 *
 * Tool/command identity, schema, types, reducer, store, replay, response
 * envelope, selectors, and view formatters live in the layered modules under
 * `tool/`, `state/`, and `view/`. This file is the package-root registration
 * surface — it mirrors `packages/rpiv-ask-user-question/ask-user-question.ts`
 * which keeps the tool registration at the package root.
 *
 * Public re-exports below preserve the package-root import surface so that
 * `index.ts`, `todo-overlay.ts`, and the global `test/setup.ts` `beforeEach`
 * continue to import from `./todo.js`.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendReport, registerReportRenderer } from "./src/transcript-style.ts";
import { onWebCommand, taskTag, todoItemView, todoListView } from "./src/pifi-web.ts";
import { loadConfig, validateGuidanceFields } from "./config.ts";
import { formatStatusLabel, t } from "./state/i18n-bridge.ts";
import { isInherited } from "./state/replay.ts";
import { executionView, selectTasksByStatus, selectTodoCounts, selectVisibleTasks, type WorkLookup } from "./state/selectors.ts";
import { applyTaskMutation } from "./state/state-reducer.ts";
import { commitState, getRenderState, getState, sid } from "./state/store.ts";
import { buildToolResult, executionReport } from "./tool/response-envelope.ts";
import {
	COMMAND_NAME,
	ERR_REQUIRES_INTERACTIVE,
	MSG_NO_TODOS,
	type TaskAction,
	type TaskMutationParams,
	TOOL_LABEL,
	TOOL_NAME,
	TodoParamsSchema,
} from "./tool/types.ts";
import { formatCommandTaskLine, renderTodoCall, renderTodoResult } from "./view/format.ts";

// English fallbacks for localized /todos section headers — the box-drawing
// decoration is part of the localized string so translators can adjust spacing.
const SECTION_PENDING = "── Pending ──";
const SECTION_IN_PROGRESS = "── In Progress ──";
const SECTION_COMPLETED = "── Completed ──";

// ---------------------------------------------------------------------------
// Public re-exports — existing consumers (overlay, tests, index.ts) keep
// importing from `./todo.js`. New code may opt into deeper imports.
// ---------------------------------------------------------------------------

export { isTransitionValid } from "./state/invariants.ts";
export { applyTaskMutation } from "./state/state-reducer.ts";
export { __resetState, getNextId, getTodos, setActiveRenderSession, sid } from "./state/store.ts";
export { deriveBlocks, detectCycle } from "./state/task-graph.ts";
export type { Task, TaskAction, TaskDetails, TaskStatus } from "./tool/types.ts";
export { TOOL_NAME } from "./tool/types.ts";

// ---------------------------------------------------------------------------
// The one mutation path, for the tool and for `/todos` actions
// ---------------------------------------------------------------------------

/** Reduces one action against the session's list and commits it unless it failed or only read. */
export function mutateTodos(sessionId: string, action: TaskAction, input: TaskMutationParams, lookup?: WorkLookup) {
	const result = applyTaskMutation(getState(sessionId), action, input, { id: randomUUID(), sessionId, lookup });
	if (result.op.kind !== "error" && result.op.kind !== "list" && result.op.kind !== "get") commitState(sessionId, result.state);
	return { op: result.op, response: buildToolResult(action, input, result.state, result.op, lookup) };
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export const DEFAULT_PROMPT_SNIPPET = "Optional execution memory for long or parallel work";
export const DEFAULT_PROMPT_GUIDELINES: string[] = [
	"Use todo only when requirements, handoffs or parallel work are hard to retain. Reuse an approved checklist. Batch related changes with apply; skip routine progress bookkeeping.",
	"Keep acceptance, decisions and blockers short. Work on ready items while waiting. Review returned work and verify requirements before claiming completion.",
];

export function registerTodoTool(pi: ExtensionAPI, work?: (sessionId: string) => WorkLookup): void {
	const guidance = validateGuidanceFields(loadConfig().guidance);
	pi.registerTool({
		name: TOOL_NAME,
		label: TOOL_LABEL,
		description:
			"Track an objective, milestones and readiness. Apply batches: an item with no ID adds it; an ID patches it. List shows actionable work; get shows one item. Legacy single-item actions remain available.",
		promptSnippet: guidance.promptSnippet ?? DEFAULT_PROMPT_SNIPPET,
		promptGuidelines: guidance.promptGuidelines ?? DEFAULT_PROMPT_GUIDELINES,
		parameters: TodoParamsSchema,
		renderShell: "self",

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sessionId = sid(ctx);
			return mutateTodos(sessionId, params.action, params as TaskMutationParams, work?.(sessionId)).response;
		},

		// renderCall reflects the FOREGROUND slot, not the calling session's. Pi's
		// `ToolRenderContext` carries no session identity (no sessionManager/sessionId),
		// so this ctx-less hook cannot re-key by caller. For the foreground session's
		// own transcript that is exactly right. A detached/child call rendered in the
		// lane-transcript viewer whose task lives only in the child's slot misses the
		// foreground lookup and falls back to `#<id>` (see renderTodoCall). That is the
		// safe outcome: per-session ids restart at 1, so searching sibling slots could
		// surface the WRONG subject — the `#<id>` fallback is intentional, not a gap.
		renderCall(args, theme, context) {
			return renderTodoCall(args as never, theme, getRenderState(), context as never);
		},

		renderResult(result, opts, theme, context) {
			return renderTodoResult(result as never, theme, opts, context as never);
		},
	});
}

// ---------------------------------------------------------------------------
// /todos slash command
// ---------------------------------------------------------------------------

export interface TodoCommandHooks {
	/** A `todo` call of this session has run but its result is not on the branch yet. */
	busy?: (sessionId: string) => boolean;
	/** A command changed the list. */
	changed?: (sessionId: string) => void | Promise<void>;
}

const EDIT = /^(show|start|pause|done|edit|delete)\s+#?(\d+)(?:\s+(@[a-z0-9]+))?(?:\s+([\s\S]+))?$/u;
const STATUS = { start: "in_progress", pause: "pending", done: "completed" } as const;

export function registerTodosCommand(pi: ExtensionAPI, work?: (sessionId: string) => WorkLookup, hooks: TodoCommandHooks = {}): void {
	registerReportRenderer(pi);

	/**
	 * `/todos start|pause|done|edit|delete <id> [@tag] [text]`: the user's own update. The task is
	 * read again after every question, and saved as an entry that replay reads like a plan seed.
	 */
	const edit = async (ctx: ExtensionContext, verb: string, id: number, tag: string | undefined, rest: string | undefined) => {
		const sessionId = sid(ctx);
		const refuse = (message: string) => ctx.ui.notify(message, "warning");
		const read = () => {
			if (sid(ctx) !== sessionId) return refuse("The session changed; nothing updated.");
			if (hooks.busy?.(sessionId)) return refuse("The agent is updating todos; try again in a moment.");
			const state = getState(sessionId);
			if (isInherited(state, sessionId)) return refuse("Inherited todos are read only until the agent takes them up.");
			const task = state.tasks.find((x) => x.id === id);
			if (!task || task.status === "deleted") return refuse(`Todo #${id} is no longer on the list.`);
			if (tag && tag !== taskTag(task)) return refuse(`Todo #${id} changed since it was shown; open it again.`);
			return { state, task };
		};
		let found = read();
		if (!found) return;
		let text = rest?.trim();
		if (verb === "edit" && !text) {
			text = (await ctx.ui.editor(`Edit todo #${id}`, found.task.subject))?.trim();
			if (!text || text === found.task.subject) return;
			found = read();
		} else if (verb === "delete") {
			if (!(await ctx.ui.confirm(`Delete todo #${id}?`, found.task.subject))) return;
			found = read();
		} else if (verb === "done" && !text && found.task.links?.length) {
			text = (await ctx.ui.input(`Evidence for todo #${id}`, "How was the linked work checked?"))?.trim();
			if (!text) return;
			found = read();
		}
		if (!found) return;
		const change = verb === "edit" ? { subject: text } : verb === "delete" ? { status: "deleted" as const } : { status: STATUS[verb as keyof typeof STATUS], ...(verb === "done" && text ? { evidence: text } : {}) };
		// Execution work goes through `apply`, which holds readiness, links and evidence to account.
		const [action, input]: [TaskAction, Omit<TaskMutationParams, "action">] = found.state.execution
			? ["apply", { items: [{ id, ...change, ...(verb === "delete" ? { evidence: "Removed by the user" } : {}) }] }]
			: verb === "delete" ? ["delete", { id }] : ["update", { id, ...change }];
		const lookup = work?.(sessionId);
		const { op, response } = mutateTodos(sessionId, action, { action, ...input } as TaskMutationParams, lookup);
		if (op.kind === "error") return refuse(op.message);
		pi.appendEntry("pi-todo:seed:v2", response.details);
		const next = getState(sessionId);
		if (next.execution) {
			pi.appendEntry("pi-todo:view:v2", { tasks: executionView(next, lookup).map(({ task, status }) => ({ id: task.id, subject: task.subject, status: task.status, viewStatus: status })), execution: { goal: next.execution.goal } });
		}
		ctx.ui.notify(`Updated todo #${id}.`, "info");
		await hooks.changed?.(sessionId);
	};

	onWebCommand(pi, [COMMAND_NAME], (_n, args) => args === "" || /^show\s+#?\d+$/u.test(args), (_n, args, ctx) => {
		const sessionId = sid(ctx);
		const state = getState(sessionId);
		const id = /\d+/u.exec(args)?.[0];
		const inherited = isInherited(state, sessionId);
		return id ? todoItemView(state, Number(id), inherited, work?.(sessionId)) : todoListView(state, inherited, work?.(sessionId));
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Show all todos on the current branch, grouped by status (/todos show|start|pause|done|edit|delete <id>)",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify(t("command.requires_interactive", ERR_REQUIRES_INTERACTIVE), "error");
				return;
			}
			const match = EDIT.exec((args ?? "").trim());
			if (match) {
				const [, verb, id, tag, rest] = match;
				if (verb !== "show") return edit(ctx, verb!, Number(id), tag, rest);
				const view = todoItemView(getState(sid(ctx)), Number(id), isInherited(getState(sid(ctx)), sid(ctx)), work?.(sid(ctx)));
				const facts = (view.body.children as Array<{ text: string }> | undefined)?.map((c) => c.text) ?? [String(view.body.text)];
				ctx.ui.notify(facts.join("\n"), "info");
				return;
			}
			const sessionId = sid(ctx);
			const state = getState(sessionId);
			if (state.execution) {
				const inherited = state.execution.originSession !== sessionId ? "Inherited reference\n" : "";
				appendReport(pi, "Todos", inherited + executionReport(state, work?.(sessionId)));
				return;
			}
			const visible = selectVisibleTasks(state);
			if (visible.length === 0) {
				ctx.ui.notify(t("command.no_todos", MSG_NO_TODOS), "info");
				return;
			}
			const groups = selectTasksByStatus(state);
			const counts = selectTodoCounts(state);

			const header: string[] = [];
			if (counts.completed > 0) header.push(`${counts.completed}/${counts.total} ${formatStatusLabel("completed")}`);
			if (counts.inProgress > 0) header.push(`${counts.inProgress} ${formatStatusLabel("in_progress")}`);
			if (counts.pending > 0) header.push(`${counts.pending} ${formatStatusLabel("pending")}`);

			const lines: string[] = [header.join(" · ")];
			if (groups.pending.length > 0) {
				lines.push(t("command.section.pending", SECTION_PENDING));
				for (const task of groups.pending) lines.push(formatCommandTaskLine(task, "○"));
			}
			if (groups.inProgress.length > 0) {
				lines.push(t("command.section.in_progress", SECTION_IN_PROGRESS));
				for (const task of groups.inProgress) lines.push(formatCommandTaskLine(task, "◐"));
			}
			if (groups.completed.length > 0) {
				lines.push(t("command.section.completed", SECTION_COMPLETED));
				for (const task of groups.completed) lines.push(formatCommandTaskLine(task, "✓"));
			}

			appendReport(pi, "Todos", lines.join("\n"));
		},
	});
}
