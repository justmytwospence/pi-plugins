/**
 * Web views for PiFi (pifi.web-command.v1): when PiFi's web app runs one of this
 * package's commands, it asks here first and shows the returned view instead of the TUI overlay.
 * Copied per package; nothing imports across package directories.
 */
import { outcome, progressText, queueReason, queueTime, runtime, shortProgress, timedOutcome, waitedText } from "./format.ts";
import { isActive, type Task } from "./registry.ts";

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
const label = (verb: string, t: Task) => `${verb} ${t.name || t.id}`.slice(0, 80);

/** The task list for PiFi’s web command. `tasks` is already scoped to the current session. */
export function tasksWebView(tasks: readonly Task[], now = Date.now()): WebView {
  const active = tasks.filter(isActive).sort((a, b) => (a.requestedAt ?? a.startedAt) - (b.requestedAt ?? b.startedAt));
  const ended = tasks.filter((t) => !isActive(t));
  const queued = active.filter((t) => t.status === "queued").length;
  const count = [`${active.length - queued} running`, queued ? `${queued} queued` : undefined, `${ended.length} ended`].filter(Boolean).join(" · ");
  const status = (t: Task) => {
    if (t.status === "queued") return `queued · ${queueReason(t)}`;
    return [outcome(t), t.status === "running" ? shortProgress(t) : undefined].filter(Boolean).join(" · ");
  };
  const body = tasks.length
    ? section(undefined, [
      text(count),
      table(["ID", "Name", "Status", "Runtime", "Queue time", "Command"], [...active, ...ended].map((t) => [
        t.id, t.name, status(t), runtime(t, now),
        waitedText(t) ?? queueTime(t, now) ?? "—", t.command.slice(0, 120),
      ])),
    ])
    : text("No background tasks.");
  // Stops and Clear ask first (`--ask`): a tap in a list is easy to get wrong.
  const stops: WebAction[] = active.map((t) => ({ label: label("Stop", t), command: `/tasks kill ${t.id} --ask`, tone: "danger" }));
  const outputs: WebAction[] = [...active, ...ended.toReversed()].map((t) => ({ label: label("Output", t), command: `/tasks output ${t.id}` }));
  const clear: WebAction[] = ended.length ? [{ label: "Clear ended", command: "/tasks clear --ask", tone: "danger" }] : [];
  const room = MAX_ACTIONS - clear.length;
  const shownStops = stops.slice(0, room);
  return { title: "Background tasks", body, actions: [...shownStops, ...outputs.slice(0, room - shownStops.length), ...clear] };
}

/** One task: its state, command and the end of its log. `output` is already bounded. */
export function taskWebView(t: Task, output: string, now = Date.now()): WebView {
  const progress = progressText(t, now);
  const facts = [
    `State: ${timedOutcome(t, now)}`,
    progress ? `Progress: ${progress}` : undefined,
    `Kind: ${t.kind} (${t.id})`,
    `Directory: ${t.cwd}`,
  ].filter((x): x is string => x !== undefined);
  return {
    title: t.name || t.id,
    body: section(undefined, [
      ...facts.map(text),
      section("Command", [{ t: "code", text: t.command.slice(0, 2_000), lang: "bash" }]),
      section("Output", [output ? { t: "code", text: output } : text("No output yet.")]),
    ]),
    actions: [
      { label: "Refresh", command: `/tasks output ${t.id}` },
      ...(isActive(t) ? [{ label: "Stop", command: `/tasks kill ${t.id} --ask`, tone: "danger" as const }] : []),
      { label: "All tasks", command: "/tasks" },
    ],
  };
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
