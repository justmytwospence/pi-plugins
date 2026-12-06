// pi-mcp-json: loads a repository's `.mcp.json` (Claude Code's project format, read by several other
// harnesses) as MCP servers in Pi. Pi's own project file is `.pi/mcp.json`; this adds the shared one.
// The file is repository content that starts processes, so it is read only in trusted projects. A
// server with the same name in a Pi `mcp.json` wins (Pi's rule for registered servers). Settings
// (`mcp-json.json`, in this project's directory under ~/.pi/agent/projects): `enabled`, `exclude`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { translateMcpJson, type Skipped } from "./translate.ts";

const DEFAULTS = { enabled: true, exclude: [] as string[] };

function repositoryRoot(cwd: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 2_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || cwd;
  } catch {
    return cwd;
  }
}

export default function (pi: ExtensionAPI): void {
  let registered = new Set<string>();
  const warned = new Set<string>();
  const notify = (ctx: ExtensionContext, key: string, message: string, level: "info" | "warning") => {
    if (!ctx.hasUI || warned.has(key)) return;
    warned.add(key);
    ctx.ui.notify(message, level);
  };

  function sync(ctx: ExtensionContext): void {
    if (typeof pi.registerMcpServer !== "function") {
      notify(ctx, "unsupported", "pi-mcp-json: this Pi cannot register MCP servers; .mcp.json is not loaded.", "warning");
      return;
    }
    const config = loadConfig("mcp-json", DEFAULTS, ctx.cwd);
    const file = path.join(repositoryRoot(ctx.cwd), ".mcp.json");
    let next: Record<string, Record<string, unknown>> = {};
    let skipped: Skipped[] = [];
    if (config.enabled && existsSync(file)) {
      if (!ctx.isProjectTrusted()) {
        notify(ctx, `untrusted:${file}`, `pi-mcp-json: ${file} not loaded: this project is not trusted.`, "info");
      } else {
        try {
          const translated = translateMcpJson(JSON.parse(readFileSync(file, "utf8")), path.dirname(file));
          const exclude = new Set(config.exclude);
          next = Object.fromEntries(Object.entries(translated.servers).filter(([name]) => !exclude.has(name)));
          skipped = translated.skipped;
        } catch {
          notify(ctx, `invalid:${file}`, `pi-mcp-json: ${file} is not valid JSON; no servers loaded.`, "warning");
        }
      }
    }
    for (const name of registered) if (!(name in next)) pi.unregisterMcpServer(name);
    const now = new Set<string>();
    for (const [name, server] of Object.entries(next)) {
      try {
        pi.registerMcpServer(name, server as never);
        now.add(name);
      } catch (error) {
        skipped.push({ name, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    registered = now;
    if (skipped.length) {
      notify(ctx, `skipped:${JSON.stringify(skipped)}`, `pi-mcp-json: skipped from .mcp.json: ${skipped.map((s) => `${s.name} (${s.reason})`).join("; ")}`, "warning");
    }
  }

  pi.on("session_start", (_event, ctx) => sync(ctx));
}
