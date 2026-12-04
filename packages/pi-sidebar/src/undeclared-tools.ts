// Sidebar's requests reuse main's tool declarations (spliced from main's request, or replayed from
// main's transcript), so the model sees only the tools main has declared. Adding a declaration would
// change the start of the request and re-send main's whole cached prompt. A tool Sidebar's session
// has but main never declared, such as web_search before main calls web_enable, is still callable
// from codemode, whose nested calls run against Sidebar's own tools.

type SystemLike = { role?: string; toolsAdded?: Array<{ name?: unknown }>; toolsRemoved?: Array<{ name?: unknown }> };

/**
 * The tools a transcript has declared to the model so far: its system messages' additions and
 * removals, in order. Undefined when it never declared any (a session from before Pi recorded them).
 */
export function declaredTools(messages: readonly unknown[]): Set<string> | undefined {
  let tools: Set<string> | undefined;
  for (const raw of messages) {
    const message = raw as SystemLike | undefined;
    if (message?.role !== "system" || !(message.toolsAdded || message.toolsRemoved)) continue;
    tools ??= new Set();
    for (const tool of message.toolsRemoved ?? []) if (typeof tool?.name === "string") tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) if (typeof tool?.name === "string") tools.add(tool.name);
  }
  return tools;
}

/** The names a successful web_enable result reports as enabled (pi-web-access's `details.enabled`). */
export function enabledByResult(details: unknown): string[] {
  const enabled = (details as { enabled?: unknown } | undefined)?.enabled;
  return Array.isArray(enabled) ? enabled.filter((name): name is string => typeof name === "string") : [];
}

/** What Sidebar's model is told instead of "Enabled: ...", when those tools stay undeclared. */
export function undeclaredNote(missing: readonly string[], codemode: boolean): string {
  const list = missing.join(", ");
  const why = `This side chat's requests reuse the main session's tool declarations, which do not include ${list}, and adding them would re-send main's whole cached prompt. So they will not appear as tools here.`;
  if (!codemode) return `${why} Main has not declared codemode either, so they cannot be called from this side chat until main enables them.`;
  const example = missing.includes("web_search") ? " For example: `return await tools.web_search({ queries: [\"...\"] })`." : "";
  return `${why} They are available from codemode instead: call them as \`await tools.<name>({...})\` in a codemode script.${example}`;
}
