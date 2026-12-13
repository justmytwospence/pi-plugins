import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";

type Result = { block?: boolean; reason?: string } | undefined;
type Decide = (event: ToolCallEvent, ctx: ExtensionContext) => Promise<Result>;
type Entry = { side: "native" | "check"; promise: Promise<Result>; current: () => boolean; paired: boolean };

const stale = (): Result => ({ block: true, reason: "tool-gate blocked this call: the shell decision became stale; the call must be reevaluated." });

/** Pair only the two entry points for the same event object, never calls sharing an ID. */
export function createShellGate(decide: Decide, generation: () => number | null) {
  const pending = new WeakMap<ToolCallEvent, Entry>();
  function run(event: ToolCallEvent, ctx: ExtensionContext, side: Entry["side"]): Entry {
    const previous = pending.get(event);
    if (previous && previous.side !== side) {
      pending.delete(event);
      previous.paired = true;
      return previous;
    }
    const revision = generation();
    let input: string | undefined;
    try { input = JSON.stringify(event.input); } catch { input = undefined; }
    const name = event.toolName;
    const id = event.toolCallId;
    const session = ctx.sessionManager.getSessionId?.();
    const current = () => {
      try {
        return revision !== null && session !== undefined && generation() === revision && event.toolName === name &&
          event.toolCallId === id && input !== undefined && JSON.stringify(event.input) === input &&
          ctx.sessionManager.getSessionId?.() === session;
      } catch { return false; }
    };
    const promise = Promise.resolve().then(() => decide(event, ctx));
    const entry = { side, promise, current, paired: false };
    pending.set(event, entry);
    return entry;
  }
  return {
    native: async (event: ToolCallEvent, ctx: ExtensionContext): Promise<Result> => {
      // No consumer is necessary for the ordinary gate, including bypass mode.
      if (pending.get(event)?.side !== "check" && (event.toolName !== "bash" || generation() === null)) return decide(event, ctx);
      const entry = run(event, ctx, "native");
      const result = await entry.promise;
      return result?.block || !entry.paired || entry.current() ? result : stale();
    },
    check: async (event: ToolCallEvent, ctx: ExtensionContext) => {
      if (pending.get(event)?.side !== "native" && (event.toolName !== "bash" || generation() === null)) return { kind: "unavailable" as const };
      const entry = run(event, ctx, "check");
      const result = await entry.promise;
      if (result?.block) return { kind: "blocked" as const, result };
      if (!entry.current()) return { kind: "blocked" as const, result: stale()! };
      return { kind: "allowed" as const, current: entry.current };
    },
  };
}
