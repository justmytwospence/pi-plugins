/**
 * Web views for PiFi (pifi.web-command.v1): when PiFi's web app runs one of this
 * package's commands, it asks here first and shows the returned view instead of the TUI overlay.
 * Copied per package; nothing imports across package directories.
 */
export const WEB_COMMAND_CHANNEL = "pifi.web-command.v1";
export type WebNode = Record<string, unknown> & { t: string };
export interface WebAction { label: string; command: string; tone?: "default" | "primary" | "danger" }
export interface WebView { title: string; body: WebNode; actions?: WebAction[] }
interface Req { version: 1; name: string; args: string; probe: boolean; ctx?: any; accept?: boolean; view?: WebView | Promise<WebView> }

export const text = (value: string): WebNode => ({ t: "text", text: value });
export const table = (columns: string[], rows: string[][]): WebNode => ({ t: "table", columns, rows });
export const section = (title: string | undefined, children: WebNode[], collapsible = false): WebNode => ({ t: "section", ...(title ? { title } : {}), ...(collapsible ? { collapsible: true } : {}), children });

/** What the views read of a run. */
export interface WebRun {
  id: string;
  status: string;
  label?: string;
  agent: string;
  model: string;
  thinking: string;
  turns: number;
  tokens: number;
  cost: number;
  seconds: number;
  activity?: string;
  error?: string;
}

/** PiFi accepts at most this many actions on a view. */
const MAX_ACTIONS = 30;
const usd = (v: number | undefined) => (v === undefined ? "-" : `$${v.toFixed(2)}`);
const nameOf = (r: WebRun) => r.label || r.agent;

/** This session's runs, newest first. */
export function runsWebView(runs: readonly WebRun[]): WebView {
  const body = runs.length
    ? table(["Run", "Status", "Label", "Agent", "Model", "Turns", "Cost"], runs.map((v) => [
      v.id.slice(0, 8), v.status === "running" && v.activity ? `running · ${v.activity.slice(0, 120)}` : v.status, nameOf(v), v.agent, v.model, String(v.turns), usd(v.cost),
    ]))
    : text("No subagent runs in this session.");
  const stats: WebAction[] = [
    { label: "Stats", command: "/subagents stats" },
    { label: "Stats (all sessions)", command: "/subagents stats all" },
  ];
  const stops: WebAction[] = runs
    .filter((v) => v.status === "running")
    .map((v) => ({ label: `Stop ${v.id.slice(0, 8)}`, command: `/subagents stop ${v.id} --ask`, tone: "danger" }));
  const open: WebAction[] = runs.map((v) => ({ label: `Open ${v.id.slice(0, 8)} ${nameOf(v)}`.slice(0, 80), command: `/subagents show ${v.id}` }));
  const room = MAX_ACTIONS - stats.length;
  const shownStops = stops.slice(0, room);
  return { title: "Subagent runs", body, actions: [...shownStops, ...open.slice(0, room - shownStops.length), ...stats] };
}

/** One run. `log` is the tail of a running run's transcript, `result` an ended run's reply. */
export function runWebView(run: WebRun, detail: { log?: string; result?: string; steer: boolean; resume: boolean }): WebView {
  const facts = [
    `Status: ${run.status}`,
    run.activity && run.status === "running" ? `Now: ${run.activity}` : undefined,
    run.error ? `Error: ${run.error}` : undefined,
    `Agent: ${run.agent} · ${run.model} · ${run.thinking}`,
    `Turns: ${run.turns} · tokens: ${run.tokens} · cost: ${usd(run.cost)} · time: ${run.seconds}s`,
    `Run: ${run.id}`,
  ].filter((x): x is string => x !== undefined);
  const output = detail.result !== undefined
    ? section("Latest result", [detail.result ? { t: "markdown", text: detail.result } : text("No output.")])
    : section("Recent activity", [detail.log ? { t: "code", text: detail.log } : text("Nothing yet.")]);
  const actions: WebAction[] = [{ label: "Refresh", command: `/subagents show ${run.id}` }];
  if (detail.steer) {
    actions.push({ label: "Steer", command: `/subagents steer ${run.id}`, tone: "primary" });
    actions.push({ label: "Stop", command: `/subagents stop ${run.id} --ask`, tone: "danger" });
  }
  if (detail.resume) actions.push({ label: "Resume", command: `/subagents resume ${run.id}`, tone: "primary" });
  actions.push({ label: "Back to runs", command: "/subagents" });
  return { title: nameOf(run).slice(0, 200), body: section(undefined, [...facts.map(text), output]), actions };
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
