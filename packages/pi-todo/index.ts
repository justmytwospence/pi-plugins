/**
 * pi-todo — Pi extension. Registers the `todo` tool, `/todos` slash
 * command, and the persistent TodoOverlay widget.
 *
 * TUI chrome strings localize at render time via the i18n bridge. Strings are
 * registered with rpiv-i18n here, once, at module init — but only when the
 * SDK is actually installed. If `@juicesharp/rpiv-i18n` is missing (standalone
 * install of just this package), the dynamic-load shim no-ops and the bridge's
 * `t(key, fallback)` returns the inline English literal at every call site.
 * The extension stays online either way.
 *
 * Adding a locale: drop `locales/<code>.json` next to en.json (mirroring the
 * key set). No edit needed here — `registerLocalesFromDir` iterates
 * `SUPPORTED_LOCALES` from the SDK. See `@juicesharp/rpiv-i18n` README →
 * "Contributing translations" for the full convention.
 *
 * Extracted from rpiv-pi@7525a5d. Tool name "todo" and widget key
 * "rpiv-todos" preserved verbatim so existing session history replays
 * correctly after upgrade.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { COLLAPSE_KEY_OFF, resolveCollapseKey } from "./config.ts";
import { I18N_NAMESPACE } from "./state/i18n-bridge.ts";
import { checkpoint, placeCheckpoint, projectReceipts, type CheckpointAnchor } from "./state/context.ts";
import { seedFromPlan, type Seed } from "./state/plan.ts";
import { isInherited, replayFromBranch } from "./state/replay.ts";
import { executionView, type WorkLookup } from "./state/selectors.ts";
import { indexWorkHistory, lookupWork, recordWorkFact, type WorkIndex } from "./state/work.ts";
import {
	clearActiveRenderSession,
	evictSession,
	getActiveRenderSession,
	getRenderState,
	getState,
	replaceState,
	setActiveRenderSession,
	sid,
} from "./state/store.ts";
import { registerTodosCommand, registerTodoTool, TOOL_NAME } from "./todo.ts";
import type { TodoOverlay } from "./todo-overlay.ts";

type I18nLoader = {
	registerLocalesFromDir: (namespace: string, packageUrl: string, options?: { label?: string }) => void;
};

/** Delay the overlay graph pre-warm until Pi's startup work has settled. */
export const PREWARM_DELAY_MS = 2000;

type TodoOverlayModule = typeof import("./todo-overlay.ts");
type TodoOverlayImporter = () => Promise<TodoOverlayModule>;

/**
 * Marker shared by the loader's poisoned-namespace error and the
 * `isStaleOverlayModuleError` predicate that lets handlers re-throw it while
 * swallowing transient load failures.
 */
const STALE_OVERLAY_MESSAGE = "Todo overlay module cache is stale; restart Pi";

/** True for the loader's latched poisoned-namespace error (see below). */
export function isStaleOverlayModuleError(e: unknown): boolean {
	return String(e).includes(STALE_OVERLAY_MESSAGE);
}

/**
 * Memoize the overlay graph after a successful load, but drop a rejected
 * promise so a failed pre-warm does not permanently replay the same rejection.
 * The export guard turns jiti's poisoned-namespace failure into a useful restart
 * error instead of a bare "TodoOverlay is not a constructor" TypeError.
 */
export function makeTodoOverlayLoader(
	importOverlay: TodoOverlayImporter = () => import("./todo-overlay.ts"),
): TodoOverlayImporter {
	let memo: Promise<TodoOverlayModule> | undefined;

	return async (): Promise<TodoOverlayModule> => {
		memo ??= importOverlay();
		const current = memo;
		let mod: TodoOverlayModule;
		try {
			mod = await current;
		} catch (error) {
			// Clear only OUR rejected promise: a late catch from a concurrent
			// awaiter must never clobber a fresh retry another caller installed.
			if (memo === current) memo = undefined;
			throw error;
		}
		if (typeof mod.TodoOverlay !== "function") {
			// Deliberately latched: the memo keeps this resolved-but-poisoned
			// namespace, so every subsequent load re-throws instead of retrying.
			// Re-importing would hand back the same cached jiti namespace — a
			// retry can never heal this; only the restart the error asks for can.
			const keys = JSON.stringify(Object.keys(mod));
			throw new Error(`${STALE_OVERLAY_MESSAGE} (resolved namespace keys: ${keys})`);
		}
		return mod;
	};
}

// Dynamic import keeps `@juicesharp/rpiv-i18n` a soft optional peer: when the
// SDK is installed alongside this package the strings register and
// `/languages` flips them live; when it isn't, the import rejects here, we
// no-op, and the bridge's English-fallback shim keeps the extension online.
//
// The `/loader` subpath is used instead of the SDK entry so the i18n-ui +
// pi-tui modules are not pulled into our load graph just to register strings.
try {
	const sdk = (await import("@juicesharp/rpiv-i18n/loader")) as I18nLoader;
	sdk.registerLocalesFromDir(I18N_NAMESPACE, import.meta.url, { label: "pi-todo" });
} catch {
	// SDK absent — extension still loads with English-only UI.
}

// pi-core's ExtensionRunner throws this exact phrase from an invalidated ctx
// proxy after session replacement/reload. Match the stable substring so genuine
// replay bugs still propagate instead of being silently swallowed.
function isStaleCtxError(e: unknown): boolean {
	return /stale after session replacement/.test(String(e));
}

/**
 * Render a caught `unknown` as a human-readable message — the `instanceof Error`
 * dance collapsed to one place. Local copy of the `formatError` in
 * packages/rpiv-workflow/internal-utils.ts:56-58 (that module disclaims its
 * public surface, so the cross-package import is not available). M2 boundary
 * duplication: tracked as a documented-constant seam.
 */
function formatError(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

export default function (pi: ExtensionAPI, importOverlay: TodoOverlayImporter = () => import("./todo-overlay.ts")) {
	let todoOverlay: TodoOverlay | undefined;
	const loadTodoOverlay = makeTodoOverlayLoader(importOverlay);
	let uiCtx: ExtensionUIContext | undefined;
	let lifecycleGeneration = 0;
	const contexts = new Map<string, ExtensionContext>();
	const anchors = new Map<string, CheckpointAnchor[]>();
	const recover = new Set<string>();
	const pendingSeeds = new Map<string, string>();
	const facts = new Map<string, WorkIndex>();
	const scanned = new Set<string>();
	const ANCHOR = "pi-todo:anchor:v2";

	const lookup = (id: string): WorkLookup => (link) => {
		if (isInherited(getState(id), id)) return "unconfirmed";
		if (!scanned.has(id)) {
			try {
				const branch = contexts.get(id)?.sessionManager.getBranch();
				if (branch) {
					let index = indexWorkHistory(branch, id);
					for (const fact of facts.get(id)?.values() ?? []) if (fact.source === "live") index = recordWorkFact(index, fact, id);
					facts.set(id, index);
					scanned.add(id);
				}
			} catch (e) { if (!isStaleCtxError(e)) throw e; }
		}
		const fact = lookupWork(facts.get(id) ?? new Map(), link);
		if (!fact || fact.unconfirmed) return "unconfirmed";
		if (fact.status === "done") return "review";
		if (fact.status === "running" && fact.kind === "service" && fact.ready) return "available";
		if (fact.status === "running" || fact.status === "queued") return "delegated";
		return "failed";
	};
	const view = (id: string) => executionView(getState(id), lookup(id));
	const restoreAuxiliary = (id: string, ctx: ExtensionContext) => {
		contexts.set(id, ctx);
		facts.delete(id);
		scanned.delete(id);
		const restored: CheckpointAnchor[] = [];
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== ANCHOR) continue;
			const a = entry.data as Partial<CheckpointAnchor> | undefined;
			if (typeof a?.text === "string" && a.text.length <= 1200 && typeof a.count === "number" && typeof a.timestamp === "number" && (a.ts === undefined || typeof a.ts === "number")) {
				restored.push({ text: a.text, count: a.count, timestamp: a.timestamp, ts: a.ts });
			}
		}
		anchors.set(id, restored);
	};

	pi.events?.on?.("execution:plan:v1", (raw: unknown) => {
		const data = raw as Partial<{ sessionId: string; plan: string; planFile: string; reply: (seed: Seed) => void }> | undefined;
		if (typeof data?.sessionId !== "string" || !contexts.has(data.sessionId) || typeof data.plan !== "string" || typeof data.planFile !== "string" || typeof data.reply !== "function") return;
		const seed = seedFromPlan(data.plan, data.planFile, data.sessionId, getState(data.sessionId));
		if (seed?.entry.data.execution) {
			pendingSeeds.set(data.sessionId, seed.entry.data.execution.id);
			data.reply(seed);
		}
	});
	pi.events?.on?.("execution:query:v1", (raw: unknown) => {
		const data = raw as Partial<{ sessionId: string; reply: (snapshot: unknown) => void }> | undefined;
		if (typeof data?.sessionId !== "string" || typeof data.reply !== "function" || !contexts.has(data.sessionId)) return;
		const id = data.sessionId;
		const objective = getState(id).execution;
		data.reply(structuredClone({ goal: objective?.goal, criteria: objective?.criteria, inherited: isInherited(getState(id), id),
			items: view(id).slice(0, 32).map(({ task, status, waiting }) => ({ id: task.id, subject: task.subject.slice(0, 200), status, waiting, blocked: task.blocked, evidence: task.evidence, links: task.links })) }));
	});
	pi.events?.on?.("execution:work:v1", (raw: unknown) => {
		const data = raw as { sessionId?: unknown; id?: unknown; producer?: unknown } | undefined;
		if (typeof data?.sessionId !== "string" || !contexts.has(data.sessionId) || typeof data.id !== "string" || (data.producer !== "bg" && data.producer !== "subagent")) return;
		const id = data.sessionId;
		const link = `${data.producer}:${data.id}`;
		const state = getState(id);
		const linked = !isInherited(state, id) && state.tasks.some((task) => task.links?.includes(link));
		const before = linked ? lookup(id)(link) : undefined;
		facts.set(id, recordWorkFact(facts.get(id) ?? new Map(), raw, id));
		if (!linked || before === lookup(id)(link)) return;
		try {
			pi.appendEntry("pi-todo:view:v2", { tasks: view(id).map(({ task, status }) => ({ id: task.id, subject: task.subject, status: task.status, viewStatus: status })), execution: state.execution && { goal: state.execution.goal } });
		} catch (e) { if (!isStaleCtxError(e)) throw e; }
		if (id === getActiveRenderSession()) void updateTodoOverlay().catch((err) => { if (!isStaleCtxError(err)) console.warn(formatError(err)); });
	});

	async function updateTodoOverlay(
		resetCompletedDisplayState = false,
		generation = lifecycleGeneration,
	): Promise<void> {
		const hasVisibleTasks = getRenderState().tasks.some((task) => task.status !== "deleted");
		if (!uiCtx || (!todoOverlay && !hasVisibleTasks)) return;

		const { TodoOverlay } = await loadTodoOverlay();
		if (generation !== lifecycleGeneration || !uiCtx) return;

		todoOverlay ??= new TodoOverlay(() => lookup(getActiveRenderSession()));
		todoOverlay.setSuppressed?.(blocked > 0);
		todoOverlay.setUICtx(uiCtx);
		if (resetCompletedDisplayState) todoOverlay.resetCompletedDisplayState();
		todoOverlay.update();
	}

	// Another extension holds `herdr:blocked` while its dialog waits on the user
	// (plan review, questions). Give the dialog the rows the list would take.
	let blocked = 0;
	pi.events?.on?.("herdr:blocked", (data: unknown) => {
		const active = (data as { active?: boolean } | undefined)?.active === true;
		blocked = Math.max(0, blocked + (active ? 1 : -1));
		todoOverlay?.setSuppressed?.(blocked > 0);
	});

	registerTodoTool(pi, lookup);
	// Sessions with a `todo` call whose result is not on the branch yet: it would replay over a
	// `/todos` update made now, so that update waits for the turn to end.
	const unsaved = new Set<string>();
	pi.on("tool_execution_start", async (event, ctx) => {
		if (event.toolName === TOOL_NAME) unsaved.add(sid(ctx));
	});
	pi.on("turn_end", async (_event, ctx) => { unsaved.delete(sid(ctx)); });
	pi.on("agent_end", async (_event, ctx) => { unsaved.delete(sid(ctx)); });
	registerTodosCommand(pi, lookup, {
		busy: (id) => unsaved.has(id),
		changed: async (id) => {
			if (id !== getActiveRenderSession()) return;
			try {
				await updateTodoOverlay();
			} catch (e) {
				if (!isStaleCtxError(e)) console.warn(`[pi-todo] overlay refresh failed: ${formatError(e)}`);
			}
		},
	});

	pi.on("context", (event, ctx) => {
		const id = sid(ctx);
		const messages = projectReceipts(event.messages);
		const state = getState(id);
		const pending = recover.delete(id) && !isInherited(state, id)
			? checkpoint(state, { unreviewed: view(id).filter((row) => row.status === "review").map((row) => row.task.id), actionable: view(id).filter((row) => row.status === "ready" || row.status === "active").map((row) => row.task.id) }) : undefined;
		const old = anchors.get(id) ?? [];
		if (!pending && !old.length) return { messages };
		const placed = placeCheckpoint(messages, old, pending ? { text: pending, timestamp: Date.now() } : undefined);
		if (pending) {
			const anchor = placed.anchors.at(-1);
			if (anchor) try { pi.appendEntry(ANCHOR, anchor); } catch (e) { if (!isStaleCtxError(e)) throw e; }
		}
		anchors.set(id, placed.anchors);
		return { messages: placed.messages };
	});
	pi.on("turn_start", async (_event, ctx) => {
		const id = sid(ctx);
		if (!pendingSeeds.has(id)) return;
		const seed = pendingSeeds.get(id);
		pendingSeeds.delete(id);
		const state = replayFromBranch(ctx);
		if (state.execution?.id !== seed) return;
		replaceState(id, state);
		if (id === getActiveRenderSession()) await updateTodoOverlay(true);
	});

	// Collapse/expand hotkey for the todo overlay. The key is resolved once at
	// factory scope from config (register-once contract: a config change needs
	// `/reload` to re-bind, same as lane-switcher's env hotkey) and the binding is
	// skipped entirely when collapseKey is "off". The handler closes over the
	// closure-local `todoOverlay` by reference and re-reads it at fire time, so an
	// overlay loaded after shortcut registration is picked up. No-op in headless
	// mode, before the overlay has loaded, or when the widget isn't currently
	// registered (auto-hidden on an empty list).
	const collapseKey = resolveCollapseKey();
	if (collapseKey !== COLLAPSE_KEY_OFF) {
		pi.registerShortcut(collapseKey as KeyId, {
			description: "Collapse or expand the todo overlay",
			handler: (ctx) => {
				if (!ctx.hasUI || !todoOverlay?.isRegistered()) return;
				todoOverlay.toggleCollapse();
			},
		});
	}

	// Re-key a session's slot from its branch, then refresh the overlay only when
	// the refreshed session IS the foreground. Shared by session_compact and
	// session_tree (verbatim-identical pre-extraction). A stale ctx (auto-compaction
	// races session disposal: pi-core invalidates the runner while still emitting the
	// event, so `ctx` may be a dead proxy whose getters throw) keeps current state —
	// the replacement session's session_start replays it. Other errors are real replay
	// bugs and must propagate. The render is sid-gated so a child never refreshes the
	// foreground overlay.
	const replayAndRefresh = async (
		ctx: ExtensionContext,
		compacting = false,
	): Promise<void> => {
		let isForeground = false;
		try {
			const id = sid(ctx);
			replaceState(id, replayFromBranch(ctx));
			if (compacting) {
				contexts.set(id, ctx);
				anchors.delete(id);
			} else restoreAuxiliary(id, ctx);
			isForeground = id === getActiveRenderSession();
		} catch (e) {
			if (!isStaleCtxError(e)) throw e;
		}
		if (isForeground) await updateTodoOverlay(true);
	};

	pi.on("session_start", async (event, ctx) => {
		let id: string;
		try {
			id = sid(ctx);
			// Every session replays into its OWN data slot (Phase 1 isolation).
			replaceState(id, replayFromBranch(ctx));
			restoreAuxiliary(id, ctx);
			if (event?.reason === "resume" || event?.reason === "startup") recover.add(id);
		} catch (e) {
			// Parity with compact/tree/shutdown: session_start is the fresh-ctx event
			// so the stale risk is low, but a stale/throwing ctx has nothing to bind —
			// swallow the known stale error and bail; let real replay bugs propagate.
			if (!isStaleCtxError(e)) throw e;
			return;
		}
		if (!ctx.hasUI) return;
		// First UI-bearing session_start claims the foreground (the interactive
		// launcher, by spawn-ordering) without eagerly loading the overlay.
		if (getActiveRenderSession() === "") setActiveRenderSession(id);
		// Only the foreground re-binds/refreshes the shared overlay. A child
		// (distinct sid) is skipped — does not rebind to a relay/stale ui.
		if (id !== getActiveRenderSession()) return;
		const generation = ++lifecycleGeneration;
		uiCtx = ctx.ui;
		await updateTodoOverlay(true, generation);
	});

	pi.on("session_compact", async (event, ctx) => {
		await replayAndRefresh(ctx, true);
		try {
			const id = sid(ctx);
			const details = event?.compactionEntry?.details as { planMode?: unknown } | undefined;
			if (!details?.planMode) recover.add(id);
		} catch (e) { if (!isStaleCtxError(e)) throw e; }
	});

	pi.on("session_tree", async (_event, ctx) => {
		try { pendingSeeds.delete(sid(ctx)); recover.delete(sid(ctx)); } catch (e) { if (!isStaleCtxError(e)) throw e; }
		await replayAndRefresh(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		// Best-effort sid: disposal can race a stale ctx (like compact). An
		// unknown/stale sid resolves to "" and is treated as foreground — the
		// safe pre-isolation default that disposes as before.
		let s: string;
		try {
			s = sid(ctx);
		} catch (e) {
			if (!isStaleCtxError(e)) throw e;
			s = "";
		}
		// The shutting-down session's own data slot is always evicted.
		evictSession(s);
		contexts.delete(s);
		anchors.delete(s);
		recover.delete(s);
		unsaved.delete(s);
		pendingSeeds.delete(s);
		facts.delete(s);
		scanned.delete(s);
		// Overlay teardown is sid-gated: a child shutdown (distinct sid) must not
		// dispose the foreground's overlay. Only the foreground's own shutdown
		// (or an unknown/stale sid) tears it down and clears the pointer.
		if (s === "" || s === getActiveRenderSession()) {
			// Invalidate pending imports before clearing the foreground binding so a
			// replaced session cannot inherit the stale overlay or UI context.
			lifecycleGeneration++;
			uiCtx = undefined;
			// `dispose()`'s first act is setWidget(KEY, undefined) on a possibly-stale
			// ui proxy, which can throw. evictSession(s) above already deleted this
			// slot, so leaving `activeRenderSession` pointing at it would resolve
			// getRenderState() to a fresh EMPTY_STATE (overlay silently renders empty).
			// try/finally guarantees the pointer-clear + overlay-drop run regardless.
			try {
				todoOverlay?.dispose();
			} finally {
				todoOverlay = undefined;
				clearActiveRenderSession();
			}
		}
	});

	// Reads getTodos() at render time; do NOT call replayFromBranch here
	// (branch is stale — message_end runs after tool_execution_end).
	pi.on("tool_execution_end", async (event) => {
		if (event.toolName !== TOOL_NAME || event.isError) return;
		try {
			await updateTodoOverlay();
		} catch (e) {
			// The tool itself succeeded — a transient overlay-load failure only
			// costs this one refresh, and the loader's cleared memo lets the next
			// update retry. Don't surface that as an extension error. The latched
			// stale-namespace error still propagates: it never self-heals, and the
			// user needs its restart guidance.
			if (isStaleOverlayModuleError(e)) throw e;
			console.warn(`[pi-todo] overlay refresh failed (will retry on next update): ${formatError(e)}`);
		}
	});

	// Evaluate the lazy graph after startup while Pi's boot-time dependency paths
	// are still stable. This loads no widget and constructs no overlay; those stay
	// deferred until a foreground session has visible tasks. A rejected pre-warm
	// is intentionally swallowed after loadTodoOverlay clears its memo, allowing
	// the first real update to retry. unref avoids holding an embedder open.
	const prewarmTimer = setTimeout(() => void loadTodoOverlay().catch(() => undefined), PREWARM_DELAY_MS);
	prewarmTimer.unref?.();

	pi.on("agent_start", async () => {
		todoOverlay?.hideCompletedTasksFromPreviousTurn();
	});
}
