// Translate a repository's `.mcp.json` (Claude Code's format) into Pi MCP server entries
// (`pi.registerMcpServer`). Entries Pi cannot use are skipped with a reason, never thrown.
import path from "node:path";

export interface Skipped { name: string; reason: string }
export interface Translation { servers: Record<string, Record<string, unknown>>; skipped: Skipped[] }

const KEEP = ["type", "command", "args", "env", "cwd", "url", "headers", "oauth", "timeout", "exposure", "toolExposure", "description", "enabled"] as const;
const TYPES = new Set(["stdio", "http", "streamable-http"]);
const NAME = /^[A-Za-z0-9_-]+$/u;

class Missing extends Error {}

/** `${VAR}` and `${VAR:-default}` from the environment; a variable that is unset with no default is an error. */
function expand(text: string, env: NodeJS.ProcessEnv): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/gu, (_all, name: string, fallback: string | undefined) => {
    const value = env[name];
    if (value !== undefined && value !== "") return value;
    if (fallback !== undefined) return fallback;
    throw new Missing(`environment variable ${name} is not set`);
  });
}

function expandDeep(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string") return expand(value, env);
  if (Array.isArray(value)) return value.map((item) => expandDeep(item, env));
  return value;
}

export function translateMcpJson(json: unknown, root: string, env: NodeJS.ProcessEnv = process.env): Translation {
  const servers: Record<string, Record<string, unknown>> = {};
  const skipped: Skipped[] = [];
  const block = json && typeof json === "object" && !Array.isArray(json) ? (json as { mcpServers?: unknown }).mcpServers : undefined;
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return { servers, skipped: [{ name: "*", reason: "mcpServers must be an object" }] };
  }
  for (const [name, raw] of Object.entries(block as Record<string, unknown>)) {
    const skip = (reason: string) => { skipped.push({ name, reason }); };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { skip("not an object"); continue; }
    if (!NAME.test(name)) { skip("invalid name (Pi allows letters, digits, _ and -)"); continue; }
    const entry = raw as Record<string, unknown>;
    if (entry.type === "sse") { skip("SSE is not supported by Pi"); continue; }
    if (entry.type !== undefined && !(typeof entry.type === "string" && TYPES.has(entry.type))) { skip(`unsupported type "${String(entry.type)}"`); continue; }
    if (typeof entry.command !== "string" && typeof entry.url !== "string") { skip("needs a command or url"); continue; }
    const out: Record<string, unknown> = {};
    for (const key of KEEP) if (entry[key] !== undefined) out[key] = entry[key];
    try {
      for (const key of ["command", "url"] as const) if (typeof out[key] === "string") out[key] = expand(out[key] as string, env);
      if (Array.isArray(out.args)) out.args = expandDeep(out.args, env);
      for (const key of ["env", "headers"] as const) {
        const table = out[key];
        if (!table || typeof table !== "object" || Array.isArray(table)) continue;
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(table as Record<string, unknown>)) {
          const value = typeof v === "string" ? expand(v, env) : v;
          if (typeof value === "string" && value.startsWith("!")) throw new Missing("a value starting with ! would run as a command in Pi");
          next[k] = value;
        }
        out[key] = next;
      }
    } catch (error) {
      if (error instanceof Missing) { skip(error.message); continue; }
      throw error;
    }
    if (typeof out.command === "string") out.cwd = typeof out.cwd === "string" && out.cwd ? path.resolve(root, out.cwd) : root;
    servers[name] = out;
  }
  return { servers, skipped };
}
