// /mcp-code [server...|all]: sign in to OAuth MCP servers with the device authorization grant
// (RFC 8628) instead of a browser redirect to localhost, for pi sessions whose browser is on another
// machine (SSH, a phone). Looks and behaves like Pi's own `/mcp` sign-in screen. The tokens go into
// pi's MCP credential store, so the built-in client sends and refreshes them as if it had signed in.

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, keyHint } from "@earendil-works/pi-coding-agent";
import { Spacer, Text, type Component, type SelectItem } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { loadServers, type HttpServer } from "./config.ts";
import { DeviceFlowError, discover, pollForTokens, requestDeviceCode, type DeviceCode } from "./device.ts";
import { remotePresent, type Present } from "./pifi-present.ts";
import { devicePrompt, offerSignIn, pickServerRemotely, type SignInOffer } from "./remote.ts";
import { hasTokens, saveTokens } from "./store.ts";
import { DeviceLoginView } from "./ui.ts";

const COMMAND = "mcp-code";
const ALL = "\u0000all";

/** Pi 1.5's `blocked` option for inline `ctx.ui.custom()` (OSC 7501 program status). The 1.2.0 types here lack it, hence the cast; older Pi ignores it. */
const blockedOn = (kind: "question" | "permission" | "auth", message: string) => ({ blocked: { kind, message } }) as never;

type Sign =
  | { state: "starting" }
  | { state: "waiting"; code: DeviceCode; expiresAt: number; issuer: string }
  | { state: "done"; refresh: boolean }
  | { state: "failed"; error: string }
  | { state: "cancelled" };

const authFile = () => join(getAgentDir(), "mcp-auth.json");

function usable(server: HttpServer): string | undefined {
  if (!server.clientId) return "no oauth.clientId";
  if (server.clientSecret) return "uses a client secret";
  return undefined;
}

function remaining(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

async function signIn(server: HttpServer, signal: AbortSignal, update: (sign: Sign) => void): Promise<void> {
  try {
    const discovery = await discover(server.url, { authServerMetadataUrl: server.authServerMetadataUrl, signal });
    const scope = server.scope ?? discovery.scopes?.join(" ");
    const code = await requestDeviceCode(discovery, { clientId: server.clientId!, scope }, { signal });
    signal.throwIfAborted();
    update({ state: "waiting", code, expiresAt: Date.now() + code.expiresIn * 1000, issuer: discovery.issuer });
    const tokens = await pollForTokens(discovery, code, { clientId: server.clientId! }, { signal });
    signal.throwIfAborted();
    await saveTokens(authFile(), server.name, server.url, tokens);
    update({ state: "done", refresh: Boolean(tokens.refresh_token) });
  } catch (error) {
    if (signal.aborted || (error instanceof DeviceFlowError && error.code === "cancelled")) update({ state: "cancelled" });
    else update({ state: "failed", error: (error as Error).message });
  }
}

/** The server menu as a PiFi client sees it. */
interface RemoteMenu {
  picked: Promise<string | undefined>;
  abort: AbortController;
}

function offerMenu(present: Present, items: SelectItem[]): RemoteMenu {
  const abort = new AbortController();
  const picked = pickServerRemotely(present, items, abort.signal);
  picked.catch(() => { /* the terminal menu stays in charge */ });
  return { picked, abort };
}

/** The `/mcp`-style menu, also answerable from a PiFi client; the first choice wins. */
function pickServer(view: DeviceLoginView, items: SelectItem[], details: string, remote: RemoteMenu | undefined): Promise<string | undefined> {
  const menu = view.menu("MCP device sign-in", items, details);
  if (!remote) return menu;
  return new Promise((resolve) => {
    void menu.then((value) => {
      remote.abort.abort("terminal");
      resolve(value);
    });
    void remote.picked.then((value) => {
      if (!remote.abort.signal.aborted) resolve(value);
    }, () => { /* the terminal menu stays in charge */ });
  });
}

/** One server's sign-in, and its client dialog when PiFi offers one. */
interface Run {
  server: HttpServer;
  abort: AbortController;
  offer?: SignInOffer;
  cancelledRemotely: boolean;
}

function prepare(servers: HttpServer[], present: Present | undefined): Run[] {
  return servers.map((server) => {
    const run: Run = { server, abort: new AbortController(), cancelledRemotely: false };
    if (present) {
      run.offer = offerSignIn(present, server.name, () => {
        run.cancelledRemotely = true;
        run.abort.abort();
      });
    }
    return run;
  });
}

function end(runs: Run[]): void {
  for (const run of runs) {
    run.offer?.retire("terminal");
    run.abort.abort();
  }
}

/** Runs the sign-ins in the view; resolves to the names that signed in. */
async function runSignIns(
  view: DeviceLoginView,
  runs: Run[],
  failedRemotely: (name: string) => void,
): Promise<string[]> {
  const { theme } = view;
  const servers = runs.map((run) => run.server);
  const signs = new Map<string, Sign>(servers.map((s) => [s.name, { state: "starting" }]));
  const single = servers.length === 1;
  const title = single ? `Sign in to ${servers[0]!.name}` : `Sign in to ${servers.length} servers`;
  const cancelHint = keyHint("tui.select.cancel", "cancel");

  const describe = (name: string, sign: Sign): Component[] => {
    const muted = (text: string) => new Text(theme.fg("muted", text), 1, 0);
    const heading = single ? [] : [new Text(theme.bold(name), 1, 0)];
    switch (sign.state) {
      case "starting":
        return [...heading, muted("Requesting a code…")];
      case "waiting": {
        const link = sign.code.verificationUriComplete ?? sign.code.verificationUri;
        return [
          ...heading,
          muted("Approve access on any device. Visit:"),
          new Text(theme.fg("accent", link), 1, 0),
          new Spacer(1),
          new Text(`${theme.fg("muted", "Code:")} ${theme.fg("accent", theme.bold(sign.code.userCode))}`, 1, 0),
          muted(`Waiting for approval… expires in ${remaining(sign.expiresAt - Date.now())}`),
        ];
      }
      case "done":
        return [...heading, new Text(theme.fg("success", `Signed in${sign.refresh ? "" : " (no refresh token)"}`), 1, 0)];
      case "failed":
        return [...heading, new Text(theme.fg("error", sign.error), 1, 0)];
      case "cancelled":
        return [...heading, muted("Cancelled")];
    }
  };

  return new Promise((resolve) => {
    let finished = false;
    const succeeded = () => [...signs].filter(([, s]) => s.state === "done").map(([n]) => n);
    const close = () => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      end(runs);
      resolve(succeeded());
    };
    const render = () => {
      if (finished) return;
      const body: Component[] = [];
      for (const [name, sign] of signs) body.push(new Spacer(1), ...describe(name, sign));
      const settled = [...signs.values()].every((s) => s.state !== "starting" && s.state !== "waiting");
      // A client cannot close the terminal screen, so a sign-in it cancelled closes it itself.
      if (settled && (runs.some((run) => run.cancelledRemotely) || [...signs.values()].every((s) => s.state === "done"))) {
        close();
        return;
      }
      view.screen(
        title,
        body,
        settled ? keyHint("tui.select.cancel", "close") : cancelHint,
        settled ? { "tui.select.cancel": close, "tui.select.confirm": close } : { "tui.select.cancel": close },
      );
    };
    const timer = setInterval(render, 1000);
    render();
    for (const run of runs) {
      const { name } = run.server;
      void signIn(run.server, run.abort.signal, (sign) => {
        signs.set(name, sign);
        if (sign.state === "waiting") {
          run.offer?.ready(devicePrompt(sign.code, sign.issuer, sign.expiresAt));
        } else if (sign.state !== "starting") {
          run.offer?.retire("pi");
          if (run.offer && sign.state === "failed") failedRemotely(name);
        }
        render();
      });
    }
  });
}

export default function mcpDeviceLogin(pi: ExtensionAPI) {
  const servers = (ctx: ExtensionCommandContext) =>
    loadServers({
      agentDir: getAgentDir(),
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
      registered: pi.getMcpServers().map((s) => ({ name: s.name, config: s.config as never })),
    });

  pi.registerCommand(COMMAND, {
    description: "Sign in to OAuth MCP servers with a device code (no localhost redirect)",
    getArgumentCompletions: (prefix) => {
      const words = prefix.trimStart().split(/\s+/);
      const last = words[words.length - 1] ?? "";
      const before = words.slice(0, -1).join(" ");
      const names = [...loadServers({ agentDir: getAgentDir(), cwd: process.cwd(), projectTrusted: false }).keys()];
      return [...names, ...(words.length === 1 ? ["all"] : [])]
        .filter((n) => n.startsWith(last) && !words.slice(0, -1).includes(n))
        .map((n) => ({ value: before ? `${before} ${n}` : n, label: n }));
    },
    handler: async (args, ctx) => {
      const available = servers(ctx);
      const words = args.trim().split(/\s+/).filter(Boolean);
      for (const name of words) {
        if (name !== "all" && !available.has(name)) {
          ctx.ui.notify(`No HTTP MCP server named "${name}"`, "error");
          return;
        }
      }
      const eligible = [...available.values()].filter((s) => !usable(s));

      // Servers named on the command line; without names, the menu chooses.
      const named = words.includes("all") ? eligible : words.length ? words.map((n) => available.get(n)!) : undefined;
      for (const server of named ?? []) {
        const problem = usable(server);
        if (problem) {
          ctx.ui.notify(`${server.name}: ${problem}; device sign-in needs a pre-registered public client`, "error");
          return;
        }
      }
      if (named && !named.length) return;

      // Servers without a pre-registered public client cannot use the device grant (Pi signs in
      // to those with dynamic client registration), so they are left out rather than offered.
      const items: SelectItem[] = [];
      if (!named) {
        if (eligible.length > 1) items.push({ value: ALL, label: "All servers", description: `${eligible.length} servers` });
        for (const server of eligible) {
          const status = hasTokens(authFile(), server.name, server.url) ? "signed in" : "not signed in";
          items.push({ value: server.name, label: server.name, description: status });
        }
        if (!items.length) {
          ctx.ui.notify("No MCP server has an oauth.clientId, which device sign-in needs", "warning");
          return;
        }
      }
      const hidden = available.size - eligible.length;
      const details = `Sign in with a code you approve on any device.${hidden ? ` ${hidden} server${hidden === 1 ? "" : "s"} without oauth.clientId not shown.` : ""}`;

      // Clients learn of the menu or the sign-ins before the terminal screen opens: Pi reports a
      // custom screen as waiting in the terminal unless a client surface already exists.
      const present = remotePresent(pi);
      let runs = named ? prepare(named, present) : [];
      const menu = !named && present ? offerMenu(present, items) : undefined;
      let signedIn: string[] | undefined;
      try {
        signedIn = await ctx.ui.custom<string[]>((tui, theme, keybindings, done) => {
          const view = new DeviceLoginView(tui, theme, keybindings);
          void (async () => {
            if (!named) {
              const picked = await pickServer(view, items, details, menu);
              if (!picked) return done([]);
              runs = prepare(picked === ALL ? eligible : [available.get(picked)!], present);
            }
            done(await runSignIns(view, runs,
              (name) => ctx.ui.notify(`Sign-in to ${name} failed; the terminal shows why`, "error")));
          })().catch((error) => {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
            done([]);
          });
          return view;
        }, blockedOn("auth", "MCP device sign-in"));
      } finally {
        menu?.abort.abort("terminal");
        end(runs);
      }

      if (!signedIn?.length) return;
      // Pi reconnects a server waiting for sign-in when its tokens change, but not one that failed (on
      // a refused refresh, say), and extensions cannot reconnect a server. Reloading reconnects all.
      if (ctx.isIdle()) {
        ctx.ui.notify(`Signed in to ${signedIn.join(", ")}; reconnecting`, "info");
        await ctx.reload();
      } else {
        ctx.ui.notify(`Signed in to ${signedIn.join(", ")}; run /reload after this turn to reconnect`, "info");
      }
    },
  });
}
