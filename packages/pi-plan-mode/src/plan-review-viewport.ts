import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, matchesKey, stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";

interface ReviewScrollView {
  child: Component;
  scrollTop: number;
  viewportHeight: number;
  getContentWidth(width: number): number;
  scrollTo(top: number, options: { disableFollow: boolean }): void;
  scrollToEnd(): void;
}

/** Optional fullscreen internals: regular terminals and RPC keep their usual presentation. */
type ReviewTui = TUI & {
  getPrimaryScrollView?(): ReviewScrollView;
  layoutRoot?: { entries?: readonly { component?: unknown }[] };
};

interface Review {
  id: string;
  tui?: ReviewTui;
  view?: ReviewScrollView;
  removeWidget(): void;
  removeKeys?(): void;
  jump: boolean;
  queued: boolean;
  suspendedKeys: number;
  wasAtStart?: boolean;
  dimensions?: string;
  anchor?: number;
  /** The plan being reviewed, for its section headings. */
  plan?: string;
}

const EMPTY: Component = { render: () => [], invalidate() {} };
const CLEAR_SENTINEL = "\u0000pi-clear-screen\u0000";

function scrollView(tui: ReviewTui | undefined): ReviewScrollView | undefined {
  if (tui?.mode !== "fullscreen") return undefined;
  const valid = (value: unknown): value is ReviewScrollView => {
    const view = value as Partial<ReviewScrollView> | undefined;
    return (
      !!view?.child &&
      typeof view.child.render === "function" &&
      typeof view.getContentWidth === "function" &&
      typeof view.scrollTo === "function" &&
      typeof view.scrollToEnd === "function" &&
      Number.isFinite(view.viewportHeight)
    );
  };
  // Before the first frame, the SDK can return its implicit (empty) scroll view.
  const direct = tui.getPrimaryScrollView?.();
  if (valid(direct) && Array.isArray((direct.child as { children?: unknown }).children)) return direct;
  const mounted = tui.layoutRoot?.entries?.find(
    (entry) => (entry.component as { primary?: boolean } | undefined)?.primary === true,
  )?.component;
  return valid(mounted) ? mounted : undefined;
}

/** Only plain Containers concatenate children without adding padding or layout transforms. */
function findPlan(
  component: Component,
  id: string,
  width: number,
  offset = 0,
): { offset: number; component: Component } | undefined {
  const tool = component as Component & { toolCallId?: string; toolName?: string };
  if (tool.toolCallId === id && tool.toolName === "exit_plan_mode") return { offset, component };
  if (component.constructor.name !== "Container") return undefined;
  for (const child of (component as Component & { children: Component[] }).children) {
    const found = findPlan(child, id, width, offset);
    if (found !== undefined) return found;
    offset += visible(child.render(width)).length;
  }
  return undefined;
}

const visible = (lines: string[]) => lines.filter((line) => line !== CLEAR_SENTINEL);

function planRow(component: Component, id: string, width: number): number | undefined {
  // SDK's default tool shell: leading spacer, then Box top padding, then the call heading.
  // Keep the padding row at the top so an optional sticky-prompt bar cannot cover the heading.
  const found = findPlan(component, id, width);
  return found && found.offset + 1;
}

/** Markup-free text for comparing a markdown heading with its rendered row. */
const plainText = (text: string) =>
  text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** The plan's markdown headings in order, outside fenced code. */
export function planHeadings(plan: string): string[] {
  const headings: string[] = [];
  let fence: string | undefined;
  for (const line of plan.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker[0];
      else if (marker[0] === fence) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line)?.[1];
    const text = heading && plainText(heading);
    if (text) headings.push(text);
  }
  return headings;
}

/** Rows (within `lines`) where each heading is rendered, matched in order. */
export function headingRows(lines: readonly string[], headings: readonly string[]): number[] {
  const rows: number[] = [];
  let next = 0;
  for (let row = 0; row < lines.length && next < headings.length; row++) {
    // Drop the card's border and gutter, and the `###` prefix of deeper headings.
    const content = plainText(stripTerminalSequences(lines[row] ?? ""))
      .replace(/^[^\p{L}\p{N}#]*(?:#+ )?/u, "")
      .replace(/\s*[│┃║|]$/u, "")
      .trim();
    if (!content) continue;
    const heading = headings[next] as string;
    // A heading too long for the width wraps: its first row is a prefix of it.
    if (content === heading || (heading.startsWith(content) && content.length >= Math.min(heading.length, 4))) {
      rows.push(row);
      next++;
    }
  }
  return rows;
}

/** A review-scoped, one-shot jump; normal renders never fight the reader's scrolling. */
export class PlanReviewViewport {
  private review?: Review;

  begin(ctx: ExtensionContext, id: string): void {
    this.end();
    if (ctx.mode !== "tui") return;
    const widget = `plan-review-viewport/${randomUUID()}`;
    const review: Review = {
      id,
      jump: true,
      queued: false,
      suspendedKeys: 0,
      removeWidget: () => ctx.ui.setWidget(widget, undefined),
    };
    this.review = review;
    // Ctrl+U / Ctrl+D move between the plan's sections while you decide (half a page where there is
    // no section to go to). Only for the review: elsewhere they stay the editor's. Pi's own
    // half-page bindings count too.
    try {
      review.removeKeys = ctx.ui.onTerminalInput((data) => {
        const up = matchesKey(data, "ctrl+u") || getKeybindings().matches(data, "tui.altScreen.halfPageUp");
        const down = matchesKey(data, "ctrl+d") || getKeybindings().matches(data, "tui.altScreen.halfPageDown");
        if ((!up && !down) || this.review !== review || review.suspendedKeys > 0) return undefined;
        return this.scrollSection(review, up ? -1 : 1) ? { consume: true } : undefined;
      });
    } catch {
      // No raw input (not the interactive TUI): the keys keep their usual meaning.
    }
    // A zero-row widget gives us Pi's stable renderer proxy without replacing any UI.
    try {
      ctx.ui.setWidget(widget, (tui) => {
        review.tui = tui as ReviewTui;
        review.view = scrollView(review.tui);
        return EMPTY;
      });
    } catch {
      this.end();
    }
  }

  restart(): void {
    if (this.review) this.review.jump = true;
  }

  /** Let the filename editor own Ctrl+U/D until its prompt closes. */
  suspendScrollKeys(): () => void {
    const review = this.review;
    if (!review) return () => {};
    review.suspendedKeys++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      review.suspendedKeys--;
    };
  }

  wrap(id: string, component: Component, plan?: string): Component {
    if (plan !== undefined && this.review?.id === id) this.review.plan = plan;
    return {
      invalidate: () => component.invalidate(),
      render: (width) => {
        const lines = [...component.render(width)];
        const review = this.review;
        if (!review || review.id !== id) return lines;
        try {
          const tui = review.tui;
          const view = scrollView(tui);
          if (!tui || !view || (review.view && review.view !== view)) return lines;
          review.view = view;
          const height = view.viewportHeight || tui.terminal.rows;
          // A plan that fits (with the call heading and Box padding) stays inline below the chat:
          // following the transcript's end already shows all of it.
          if (lines.length + 2 <= height) {
            if (review.jump) {
              // A new review (or a revision shorter than the last) follows the end again.
              review.jump = false;
              queueMicrotask(() => {
                if (this.review !== review) return;
                view.scrollToEnd();
                tui.requestRender();
              });
            }
            return lines;
          }
          // A longer one gets enough temporary tail to put its top at the top of the view; no
          // transcript entries are added.
          while (lines.length < height - 1) lines.push("");
          if (!review.queued) {
            // Capture this before layout can clamp scrollTop during a resize.
            review.wasAtStart = view.scrollTop === review.anchor;
            review.queued = true;
            // Wait until the whole frame (including the approval picker) has laid out.
            queueMicrotask(() => this.anchor(review));
          }
        } catch {
          // An unsupported/stale renderer must never prevent approval.
        }
        return lines;
      },
    };
  }

  private anchor(review: Review): void {
    review.queued = false;
    if (this.review !== review) return;
    try {
      const tui = review.tui;
      const view = scrollView(tui);
      if (!tui || !view || view !== review.view || view.viewportHeight <= 0) return;
      const width = view.getContentWidth(tui.terminal.columns);
      const dimensions = `${width}:${view.viewportHeight}`;
      if (!review.jump && dimensions === review.dimensions) return;
      const atStart = review.wasAtStart || view.scrollTop === review.anchor;
      const row = planRow(view.child, review.id, width);
      if (row === undefined) return;
      review.dimensions = dimensions;
      review.anchor = row;
      if (review.jump || atStart) {
        view.scrollTo(row, { disableFollow: true });
        // A growing viewport needs one more frame to grow the temporary tail as well.
        review.jump = view.scrollTop !== row;
        tui.requestRender();
      }
    } catch {
      review.jump = false;
    }
  }

  /** Where each section of the plan starts in the transcript, the plan's own top first. */
  private sectionTops(review: Review, view: ReviewScrollView, width: number): number[] {
    const found = findPlan(view.child, review.id, width);
    if (!found) return [];
    const top = found.offset + 1;
    const headings = review.plan ? planHeadings(review.plan) : [];
    const rows = headings.length ? headingRows(visible(found.component.render(width)), headings) : [];
    // One row above each heading, as at the plan's top; one right below the top is the top.
    return [top, ...rows.map((row) => found.offset + row - 1).filter((row) => row > top + 2)];
  }

  /**
   * Scroll the transcript to the next (1) or previous (-1) section of the plan, or half its height
   * where there is none that way; false without a full-screen view.
   */
  private scrollSection(review: Review, direction: -1 | 1): boolean {
    try {
      const tui = review.tui;
      const view = scrollView(tui);
      if (!tui || !view || view.viewportHeight <= 0) return false;
      const tops = this.sectionTops(review, view, view.getContentWidth(tui.terminal.columns));
      const current = view.scrollTop;
      const section =
        direction > 0 ? tops.find((row) => row > current) : tops.filter((row) => row < current).at(-1);
      const step = Math.max(1, Math.floor(view.viewportHeight / 2));
      const half = Math.max(0, current + direction * step);
      view.scrollTo(section ?? half, { disableFollow: true });
      // The reader moved: resizes no longer snap back to the plan's top.
      review.jump = false;
      review.tui.requestRender();
      return true;
    } catch {
      return false;
    }
  }

  end(): void {
    const review = this.review;
    this.review = undefined; // Invalidates queued jumps and removes padding from old components.
    if (!review) return;
    try {
      review.removeKeys?.();
    } catch {
      // Already gone with the UI.
    }
    try {
      review.removeWidget();
    } catch {
      // A dead UI must not prevent restoring follow-to-latest below.
    } finally {
      try {
        review.view?.scrollToEnd();
        review.tui?.requestRender();
      } catch {
        // The session may already have replaced or stopped its renderer.
      }
    }
  }
}
