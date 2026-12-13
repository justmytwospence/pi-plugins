import { matchesKey } from "@earendil-works/pi-tui";
import type { HostView } from "./host-view.ts";
import { loadBreakdown } from "./scheduling-history.ts";
import { banner, bottom, row, rule } from "./frame.ts";
import type { Theme } from "./dialog.ts";

type Job = HostView["jobs"][number];
const age = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};
const cores = (n: number | undefined) => n === undefined ? "unknown" : `${n.toFixed(1)} cores`;
const LANE = { legacy: "Heavy", bulk: "Bulk", bounded: "Small job", unmanaged: "Unmanaged" } as const;
const request = (job: Job) => `${LANE[job.load]}${job.workers === undefined ? "" : ` · ${job.workers} worker${job.workers === 1 ? "" : "s"}`}`;
const position = (job: Job) => job.ahead !== undefined ? `${job.ahead} ahead` : job.earlier !== undefined ? `${job.earlier} earlier` : "position unknown";

/** Read-only host snapshot; it never reads logs or dispatches task actions. */
export class HostQueueView {
  private view: HostView | undefined;
  private selectedId: string | undefined;
  private selected = 0;
  private scroll = 0;
  private page = 3;
  private details = false;
  private initialized = false;

  constructor(private readonly ownKey: string) {}

  update(view: HostView | undefined): void {
    this.view = view;
    const jobs = view?.jobs ?? [];
    if (!this.initialized && jobs.length) {
      const ownWaiter = jobs.findIndex(j => j.ownerKey === this.ownKey && j.state === "queued");
      const ownRunner = jobs.findIndex(j => j.ownerKey === this.ownKey && j.state === "running");
      this.selected = ownWaiter >= 0 ? ownWaiter : ownRunner >= 0 ? ownRunner : 0;
      this.selectedId = jobs[this.selected]?.id;
      this.initialized = true;
    } else {
      const kept = jobs.findIndex(j => j.id === this.selectedId);
      this.selected = kept >= 0 ? kept : Math.min(this.selected, Math.max(0, jobs.length - 1));
      this.selectedId = jobs[this.selected]?.id;
      if (!this.selectedId) this.details = false;
    }
  }

  /** Returns false only when a back key should close the containing dialog. */
  handleInput(data: string): boolean {
    if ((["escape", "ctrl+c", "q", "left", "h"] as const).some(k => matchesKey(data, k))) {
      if (!this.details) return false;
      this.details = false;
      return true;
    }
    const jobs = this.view?.jobs ?? [];
    if (this.details) return true;
    if (matchesKey(data, "enter") || matchesKey(data, "right") || matchesKey(data, "l")) {
      if (jobs[this.selected]) this.details = true;
    } else if (matchesKey(data, "up") || matchesKey(data, "k")) this.selected--;
    else if (matchesKey(data, "down") || matchesKey(data, "j")) this.selected++;
    else if (matchesKey(data, "pageUp")) this.selected -= this.page;
    else if (matchesKey(data, "pageDown")) this.selected += this.page;
    else if (matchesKey(data, "ctrl+u")) this.selected -= Math.max(1, Math.floor(this.page / 2));
    else if (matchesKey(data, "ctrl+d")) this.selected += Math.max(1, Math.floor(this.page / 2));
    this.selected = Math.max(0, Math.min(this.selected, jobs.length - 1));
    this.selectedId = jobs[this.selected]?.id;
    return true;
  }

  render(width: number, height: number, theme: Theme, now: number): string[] {
    if (width < 12) return [];
    const v = this.view;
    const fresh = v && v.sampledAt <= now + 2_000 && now - v.sampledAt <= 15_000;
    const lines: string[] = [];
    const selected = v?.jobs[this.selected];
    if (!fresh) lines.push("No recent host data");
    else if (this.details && selected) {
      const j = selected;
      lines.push(`${j.state} · ${j.project} · ${j.label}${j.ownerKey === this.ownKey ? " · This session" : ""}`);
      lines.push(`Request: ${request(j)}`);
      lines.push(`Submitted: ${new Date(j.submittedAt).toLocaleString()} · elapsed ${age(now - (j.startedAt ?? j.submittedAt))}`);
      if (j.state === "queued") {
        lines.push(`Waiting: ${j.reason ?? "unknown"} · ${position(j)}`);
        const earlier = v.jobs.slice(0, this.selected).filter((row) => row.state === "queued" && row.load === j.load);
        if (j.load === "bounded") {
          const holders = v.jobs.filter((row) => row.load === "bounded" && row.state !== "queued");
          for (const holder of holders.slice(0, 4)) lines.push(`Lane user: ${holder.project} · ${holder.label}`);
          if (holders.length > 4) lines.push(`… and ${holders.length - 4} more reported`);
        }
        for (const row of earlier.slice(0, 4)) lines.push(`Earlier: ${row.project} · ${row.label}`);
        if (earlier.length > 4) lines.push(`… and ${earlier.length - 4} more reported`);
      }
      if (j.state !== "queued") lines.push(`CPU: ${cores(j.cores)} · sample ${age(now - v.sampledAt)} ago`);
      if (j.fraction !== undefined) lines.push(`Progress: ${Math.round(j.fraction * 100)}%${j.progressAt === undefined ? "" : ` · ${age(now - j.progressAt)} ago`}`);
      if (j.etaAt !== undefined && j.etaAt > now && j.progressAt !== undefined && now - j.progressAt <= 30_000) lines.push(`ETA: ${age(j.etaAt - now)}`);
    } else if (!v.jobs.length) lines.push("No active jobs reported");
    else {
      let last = "";
      for (const [i, j] of v.jobs.entries()) {
        const group = j.state === "queued" ? "Queued" : "Running";
        if (group !== last) { lines.push(group); last = group; }
        const on = i === this.selected;
        const own = j.ownerKey === this.ownKey ? " · This session" : "";
        const stat = j.state === "queued" ? position(j) : cores(j.cores);
        const progress = j.fraction === undefined ? "" : ` · ${Math.round(j.fraction * 100)}%${j.etaAt !== undefined && j.etaAt > now && j.progressAt !== undefined && now - j.progressAt <= 30_000 ? ` · ETA ${age(j.etaAt - now)}` : ""}`;
        const detail = j.state === "queued" ? `${request(j)} · ${age(now - j.submittedAt)} waiting · ${j.reason ?? "reason unknown"}` : `${progress.slice(3)}${progress ? " · " : ""}${age(now - (j.startedAt ?? j.submittedAt))} elapsed`;
        lines.push(` ${on ? "›" : " "} ${j.state}${width < 80 ? own : ""} · ${j.project} · ${j.label}${width >= 80 ? own : ""} · ${stat}${width >= 80 ? ` · ${detail}` : ""}`);
        if (width < 80 && on) lines.push(`    ${detail}`);
      }
    }
    const summary = fresh ? `CPU ${v.busyPercent === undefined ? "unknown" : `${Math.round(v.busyPercent)}%`}${v.cpuCount === undefined ? "" : ` of ${v.cpuCount}`} · memory ${v.memory} · updated ${age(now - v.sampledAt)} ago` : "Host data unavailable";
    const out = [banner("Host queue · read only", width, theme), row(summary, width, theme)];
    if (fresh && v.budget && v.laneWidth) out.push(row(`Bulk sizing ${v.budget} workers · Small lane ${v.laneWidth}`, width, theme));
    if (fresh && v.partial) out.push(row("Partial coverage", width, theme));
    if (fresh) out.push(row(`Pi sessions ${cores(v.piCores)} · Other / unattributed ${cores(v.otherCores)}`, width, theme));
    if (fresh && height >= 14) {
      const { managed, outside } = loadBreakdown(v);
      const value = (n: number | undefined) => width < 60 ? n === undefined ? "?" : n.toFixed(1) : cores(n);
      out.push(row(`Managed ${value(managed)} · Outside ${value(outside)}`, width, theme));
    }
    out.push(rule(width, theme));
    this.page = Math.max(1, height - out.length - 3);
    if (!this.details && fresh && selected) {
      const marker = ` › ${selected.state}${width < 80 && selected.ownerKey === this.ownKey ? " · This session" : ""} · ${selected.project} · ${selected.label}`;
      const line = lines.findIndex(s => s.startsWith(marker));
      if (line < this.scroll) this.scroll = Math.max(0, line);
      if (line >= this.scroll + this.page) this.scroll = line - this.page + 1;
    } else this.scroll = 0;
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, lines.length - this.page)));
    for (let i = 0; i < this.page; i++) out.push(row(lines[this.scroll + i] ?? "", width, theme));
    out.push(rule(width, theme), row(this.details ? "h/esc list · tab switch" : "j/k move · enter details · tab switch · esc back", width, theme), bottom(width, theme));
    return out;
  }
}
