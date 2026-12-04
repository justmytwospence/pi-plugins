import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExtensionContext,
  type ExtensionToolContext,
  initTheme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  getKeybindings,
  ScrollView,
  stripTerminalSequences,
  type Terminal,
  Text,
  TuiAltScreen,
  VStack,
} from "@earendil-works/pi-tui";
import { afterEach, expect, test, vi } from "vitest";
import { ToolExecutionComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { InteractiveMode } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js";
import { createInteractiveTuiReference } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js";
import { renderLayoutFrame } from "../node_modules/@earendil-works/pi-tui/dist/layout.js";
import { EXIT_TOOL, registerInlinePlanMode } from "../src/inline-plan.js";
import { PlanNameInput } from "../src/plan-name-input.js";
import { PlanReviewViewport } from "../src/plan-review-viewport.js";
import { createMockContext, createMockPi } from "./shared/support.js";

// Each component lockfile installs its own SDK copy. Share the fixture's real SDK
// classes with cc-render so its prototype patches and instanceof checks hit the host.
vi.mock(
  "../../pi-cc-render/node_modules/@earendil-works/pi-coding-agent",
  async () => import("@earendil-works/pi-coding-agent"),
);
vi.mock("../../pi-cc-render/node_modules/@earendil-works/pi-tui", async () => import("@earendil-works/pi-tui"));

class MemoryTerminal implements Terminal {
  columns = 64;
  rows = 35;
  kittyProtocolActive = false;
  start() {
    throw new Error("Live terminal startup is forbidden");
  }
  stop() {}
  async drainInput() {}
  write() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}

const directories: string[] = [];
const rendererCleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of rendererCleanups.splice(0).reverse()) cleanup();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function setup(plan: string, scrollbar: "always" | "hidden" = "always", withTodo = false) {
  initTheme("dark", false);
  const terminal = new MemoryTerminal();
  const renderer = new TuiAltScreen(terminal);
  vi.spyOn(renderer, "requestRender").mockImplementation(() => {});
  let activeRenderer = renderer;
  const reference = createInteractiveTuiReference(() => activeRenderer);
  const chat = new Container();
  chat.addChild(new Text("Previous conversation with wrapped lines. ".repeat(120), 0, 0));
  const document = new Container();
  document.addChild(chat);
  const scroll = new ScrollView(document, { primary: true, follow: "end", scrollbar });
  let editorText = "Your prompt";
  const editor = Object.assign(new Text(editorText, 0, 0), {
    getText: () => editorText,
    setText: (value: string) => {
      editorText = value;
    },
  });
  const editorContainer = new Container();
  editorContainer.addChild(editor);
  const above = new Container();
  const below = new Container();
  const root = new VStack([{ component: scroll, basis: 0, grow: 1 }, above, editorContainer, below]);
  renderer.setLayoutRoot(root);
  // Use the SDK's real widget and selector lifecycles, without starting a terminal/session.
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    ui: reference,
    editor,
    editorContainer,
    widgetContainerAbove: above,
    widgetContainerBelow: below,
    extensionWidgetsAbove: new Map(),
    extensionWidgetsBelow: new Map(),
    programStatus: { setBlocked() {} },
    keybindings: getKeybindings(),
    disposeActiveSelector() {},
  }) as {
    setExtensionWidget: ExtensionContext["ui"]["setWidget"];
    showExtensionCustom: ExtensionContext["ui"]["custom"];
  };
  const ctx = createMockContext({ mode: "tui", hasUI: true }).ctx as ExtensionToolContext;
  ctx.ui.setWidget = mode.setExtensionWidget.bind(mode);
  ctx.ui.custom = mode.showExtensionCustom.bind(mode);
  ctx.model = {
    provider: "anthropic",
    id: "claude-opus-5-5",
    name: "Opus",
    reasoning: true,
  } as ExtensionContext["model"];
  ctx.modelRegistry.find = (() => ctx.model) as typeof ctx.modelRegistry.find;
  // Raw terminal input, as Pi hands it to extensions before the focused component.
  const keyHandlers = new Set<(data: string) => { consume?: boolean } | undefined>();
  ctx.ui.onTerminalInput = (handler) => {
    keyHandlers.add(handler);
    return () => keyHandlers.delete(handler);
  };
  const press = (data: string) => [...keyHandlers].some((handler) => handler(data)?.consume === true);
  const mock = createMockPi();
  const directory = mkdtempSync(join(tmpdir(), "plan-review-"));
  directories.push(directory);
  const inline = registerInlinePlanMode(mock.pi, {
    safeSubcommands: () => undefined,
    plansDirectory: () => directory,
    approved() {},
    implementationChoices: () => ({
      planning: { provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "medium" },
      planningName: "Opus",
    }),
    compactHere() {},
    implementHere: () => "implement",
    toggleKey: () => undefined,
  });
  // Registering the inline unit directly still requires the real lifecycle initialization.
  for (const handler of mock.events.get("session_start") ?? []) handler({}, ctx);
  inline.enter(ctx);
  writeFileSync(inline.planFile as string, plan);
  const definition = mock.tools.find((tool) => tool.name === EXIT_TOOL) as unknown as ToolDefinition;
  const card = new ToolExecutionComponent(EXIT_TOOL, "review-id", {}, {}, definition, reference, "/fixture");
  card.markExecutionStarted();
  if (withTodo) {
    const todo = new ToolExecutionComponent("todo", "todo-id", {}, {}, undefined, reference, "/fixture");
    todo.markExecutionStarted();
    todo.updateResult({ content: [{ type: "text", text: "Plan ready for review" }], isError: false }, false);
    chat.addChild(todo);
  }
  chat.addChild(card);
  const internals = renderer as unknown as { currentLayout: ReturnType<typeof renderLayoutFrame> };
  const frame = () => {
    const layout = renderLayoutFrame(root, terminal.columns, terminal.rows, () => renderer.requestRender());
    internals.currentLayout = layout;
    return layout;
  };
  const settle = async () => {
    // First frame lays out the picker; the jump runs after layout. Subsequent frames
    // settle temporary tail sizing against that actual chat viewport.
    for (let i = 0; i < 4; i++) {
      frame();
      await Promise.resolve();
    }
    return frame();
  };
  frame();
  const run = (params: { changes?: string[] } = {}, signal?: AbortSignal) =>
    definition.execute(
      "review-id",
      params,
      signal,
      (update) => {
        card.updateResult({ ...update, isError: false }, true);
      },
      ctx,
    );
  const picker = () => editorContainer.children[0] as Component;
  const choose = (index = 0, expected?: string) => {
    const selector = picker();
    for (let i = 0; i < index; i++) selector.handleInput?.("\x1b[B");
    if (expected) expect(selector.render(64).map(stripTerminalSequences).join("\n")).toContain(`→ ${expected}`);
    selector.handleInput?.("\r");
  };
  const top = () =>
    chat.children
      .slice(0, chat.children.indexOf(card))
      .reduce((rows, child) => rows + child.render(scroll.getContentWidth(terminal.columns)).length, 1);
  const widgets = () => (mode as unknown as { extensionWidgetsAbove: Map<string, unknown> }).extensionWidgetsAbove;
  return {
    terminal,
    renderer,
    scroll,
    chat,
    card,
    mode,
    ctx,
    mock,
    run,
    choose,
    picker,
    press,
    keyHandlers,
    settle,
    frame,
    top,
    widgets,
    planFile: inline.planFile as string,
    replaceRenderer: (next: TuiAltScreen) => {
      activeRenderer = next;
    },
  };
}

test.each([46, 120].flatMap((width) => [true, false].map((summary) => ({ width, summary }))))(
  "revised approval at $width columns (summary: $summary) shows the full-plan start, not a raw diff",
  async ({ width, summary }) => {
    const h = setup("# Declined plan\n\nOld storage choice.");
    h.terminal.columns = width;
    const initial = h.run();
    await h.settle();
    h.choose(3, "No, keep planning");
    await initial;
    writeFileSync(h.planFile, `# Revised beginning\n\n${longPlan}`);
    const revised = h.run(summary ? { changes: ["Use Redis for storage."] } : {});
    const layout = await h.settle();
    const screen = layout.lines.map(stripTerminalSequences).join("\n");
    if (summary) {
      expect(screen).toContain("What changed");
      expect(screen).toContain("Use Redis for storage.");
    } else {
      expect(screen).toContain("Plan revised since your last review.");
      expect(screen).not.toContain("What changed");
    }
    expect(screen).toContain("Revised beginning");
    expect(screen).not.toContain("Changes since the plan you declined:");
    expect(screen).not.toContain("Old storage choice.");
    const before = h.scroll.scrollTop;
    expect(h.press("\x04")).toBe(true);
    await h.settle();
    expect(h.scroll.scrollTop).toBeGreaterThan(before);
    h.choose();
    await revised;
  },
);

const longPlan =
  "# Beginning of plan\n\n" +
  Array.from({ length: 80 }, (_, i) => `Step ${i + 1}: carefully implement and verify this part of the feature.`).join(
    "\n",
  );

test.each(["long"])("actual SDK puts a %s plan at the top only after the picker has laid out", async (size) => {
  const h = setup(size === "long" ? longPlan : "# Beginning of plan\n\nDo it.");
  const result = h.run();
  const layout = await h.settle();
  expect(h.scroll.scrollTop).toBe(h.top());
  expect(h.scroll.isFollowingEnd).toBe(false);
  expect(layout.lines[2]).toContain("Plan review");
  expect(layout.lines[3]).toContain("Beginning of plan");
  expect(layout.lines.join("\n")).toContain("Implement this plan?");
  expect(h.widgets().size).toBe(1);
  h.choose();
  const approved = await result;
  h.card.updateResult({ ...approved, isError: false }, false);
  await h.settle();
  expect(h.widgets().size).toBe(0);
  expect(h.scroll.isFollowingEnd).toBe(true);
  expect(h.card.render(64).length).toBeLessThan(size === "long" ? 40 : 12);
});

test.each(["long", "short"])("cc-render keeps a pending %s plan visible after todo", async (size) => {
  // Test-only sibling imports: do not introduce a runtime plugin dependency or
  // pull cc-render's source tree into plan-mode's TypeScript rootDir.
  const defaultModePath = new URL("../../pi-cc-render/src/renderer/default-mode.ts", import.meta.url).pathname;
  const groupingPath = new URL("../../pi-cc-render/src/renderer/tool/grouping.ts", import.meta.url).pathname;
  const { installDefaultMode } = await import(defaultModePath);
  const { installToolGrouping, ToolGroupComponent } = await import(groupingPath);
  const styled = installDefaultMode(new Map());
  rendererCleanups.push(() => styled.shutdown());
  const grouping = installToolGrouping(() => true);
  rendererCleanups.push(() => grouping.shutdown());
  const h = setup(size === "long" ? longPlan : "# Beginning of plan\n\nDo it.", "always", true);
  grouping.setTheme(h.ctx.ui.theme);
  const result = h.run();
  try {
    const layout = await h.settle();
    const screen = layout.lines.map(stripTerminalSequences).join("\n");
    expect(h.chat.children).toContain(h.card);
    expect(h.chat.children.some((child) => child instanceof ToolGroupComponent)).toBe(false);
    // The tool is renderShell "self": cc-render keeps its renderer, so the card is the tone row and block.
    expect(stripTerminalSequences(h.card.render(64).join("\n"))).toContain("? Plan review");
    expect(screen).toContain("Beginning of plan");
    expect(screen).toContain(size === "long" ? "Step 1:" : "Do it.");
    expect(screen).toContain("Implement this plan?");
    expect(h.widgets().size).toBe(1);
    if (size === "long") {
      expect(h.scroll.scrollTop).toBe(h.top());
      expect(h.scroll.isFollowingEnd).toBe(false);
      const start = h.scroll.scrollTop;
      const half = Math.floor(h.scroll.viewportHeight / 2);
      expect(h.press("\x04")).toBe(true);
      await h.settle();
      expect(h.scroll.scrollTop).toBe(start + half);
      expect(h.press("\x15")).toBe(true);
      await h.settle();
      expect(h.scroll.scrollTop).toBe(start);
    } else {
      expect(h.scroll.isFollowingEnd).toBe(true);
      expect(h.card.render(h.scroll.getContentWidth(h.terminal.columns)).length).toBeLessThan(
        h.scroll.viewportHeight - 4,
      );
    }
  } finally {
    h.choose();
    const approved = await result;
    h.card.updateResult({ ...approved, isError: false }, false);
    await h.settle();
  }
  expect(h.widgets().size).toBe(0);
  expect(h.keyHandlers.size).toBe(0);
  expect(h.scroll.isFollowingEnd).toBe(true);
});

test("ctrl+d and ctrl+u scroll the plan half a page while you decide, and only then", async () => {
  const h = setup(longPlan);
  const result = h.run();
  await h.settle();
  const start = h.scroll.scrollTop;
  const half = Math.floor(h.scroll.viewportHeight / 2);
  expect(h.press("\x04")).toBe(true); // ctrl+d
  expect(h.scroll.scrollTop).toBe(start + half);
  await h.settle();
  expect(h.scroll.scrollTop).toBe(start + half); // rerenders keep the reader's place
  expect(h.press("\x15")).toBe(true); // ctrl+u
  expect(h.scroll.scrollTop).toBe(start);
  expect(h.press("x")).toBe(false); // other keys go to the picker
  h.choose();
  await result;
  expect(h.keyHandlers.size).toBe(0); // after the review, ctrl+u/ctrl+d are the editor's again
});

test("ctrl+d and ctrl+u move between the plan's sections, then half a page past the last", async () => {
  const steps = (n: number) =>
    Array.from({ length: n }, (_, i) => `Step ${i + 1}: carefully implement and verify this part.`).join("\n\n");
  const plan = `# Sectioned plan\n\n${steps(4)}\n\n## Context \`with_code\`\n\n${steps(12)}\n\n\`\`\`\n## not a heading\n\`\`\`\n\n### Verification\n\n${steps(30)}`;
  const h = setup(plan);
  const result = h.run();
  await h.settle();
  const start = h.scroll.scrollTop;
  // A section starts one row below the top of the view, as the plan itself does.
  const row = () => stripTerminalSequences(h.frame().lines[1] ?? "");
  expect(h.press("\x04")).toBe(true);
  await h.settle();
  expect(row()).toContain("Context with_code");
  expect(h.press("\x04")).toBe(true);
  await h.settle();
  expect(row()).toContain("### Verification");
  const last = h.scroll.scrollTop;
  expect(h.press("\x04")).toBe(true); // no section below: half a page
  expect(h.scroll.scrollTop).toBe(last + Math.floor(h.scroll.viewportHeight / 2));
  expect(h.press("\x15")).toBe(true);
  expect(h.scroll.scrollTop).toBe(last);
  expect(h.press("\x15")).toBe(true);
  await h.settle();
  expect(row()).toContain("Context with_code");
  expect(h.press("\x15")).toBe(true);
  expect(h.scroll.scrollTop).toBe(start);
  h.choose();
  await result;
});

test.each(["\x0b", "\x15"])("filename editing receives %j instead of review scrolling", async (clear) => {
  const h = setup(longPlan);
  const result = h.run();
  await h.settle();
  h.choose(2, "Save for later");
  await h.settle();
  expect(h.picker()).toBeInstanceOf(PlanNameInput);
  expect(h.picker().render(120).map(stripTerminalSequences).join("\n")).toContain("beginning-of-plan");
  const position = h.scroll.scrollTop;
  const send = (data: string) => {
    expect(h.press(data)).toBe(false);
    h.picker().handleInput?.(data);
  };
  if (clear === "\x0b") send("\x01"); // Ctrl+A, then Ctrl+K deletes the suggestion to the right.
  send(clear); // Ctrl+U deletes it to the left from the initial end position.
  expect(h.picker().render(120).map(stripTerminalSequences).join("\n")).not.toContain("beginning-of-plan");
  send("replacement");
  await h.settle();
  expect(h.scroll.scrollTop).toBe(position);
  send("\r");
  const saved = await result;
  const details = saved.details as { savedFile: string; outcome: string };
  expect(details.outcome).toBe("saved");
  expect(details.savedFile).toBe(join(h.planFile, "..", "replacement.md"));
  expect(readFileSync(details.savedFile, "utf8").trim()).toBe(longPlan);
  expect(existsSync(join(h.planFile, "..", "beginning-of-plan.md"))).toBe(false);
  expect(h.keyHandlers.size).toBe(0);
});

test.each(["escape", "ctrl+c", "abort"])("filename %s releases suspended review keys", async (ending) => {
  const h = setup(longPlan);
  const controller = new AbortController();
  const result = h.run({}, controller.signal);
  await h.settle();
  h.choose(2, "Save for later");
  await h.settle();
  expect(h.picker()).toBeInstanceOf(PlanNameInput);
  const position = h.scroll.scrollTop;
  expect(h.press("\x15")).toBe(false);
  expect(h.press("\x04")).toBe(false);
  expect(h.scroll.scrollTop).toBe(position);
  if (ending === "abort") controller.abort();
  else h.picker().handleInput?.(ending === "escape" ? "\x1b" : "\x03");
  await h.settle();
  if (ending !== "abort") {
    expect(h.picker()).not.toBeInstanceOf(PlanNameInput);
    expect(h.press("\x04")).toBe(true);
    expect(h.scroll.scrollTop).toBe(position + Math.floor(h.scroll.viewportHeight / 2));
    expect(h.press("\x15")).toBe(true);
    expect(h.scroll.scrollTop).toBe(position);
    h.picker().handleInput?.("\x1b");
  }
  await result;
  expect(h.keyHandlers.size).toBe(0);
  expect(h.widgets().size).toBe(0);
  expect(h.scroll.isFollowingEnd).toBe(true);
  // A subsequent review must not inherit the aborted filename prompt's suspension.
  if (ending === "abort") {
    const next = h.run();
    await h.settle();
    const start = h.scroll.scrollTop;
    expect(h.press("\x04")).toBe(true);
    expect(h.scroll.scrollTop).toBeGreaterThan(start);
    expect(h.press("\x15")).toBe(true);
    expect(h.scroll.scrollTop).toBe(start);
    h.choose();
    await next;
  }
});

test("a stale branch review's release cannot resume a newer review's filename prompt", async () => {
  const h = setup(longPlan);
  const viewport = new PlanReviewViewport();
  viewport.begin(h.ctx, "old-branch-review");
  const releaseOld = viewport.suspendScrollKeys();
  viewport.begin(h.ctx, "review-id"); // Branch replacement ends the old review first.
  viewport.wrap("review-id", new Text(longPlan, 0, 0)).render(64);
  await h.settle();
  const releaseNew = viewport.suspendScrollKeys();
  h.scroll.scrollTo(10, { disableFollow: true });
  const start = h.scroll.scrollTop;
  releaseOld();
  releaseOld(); // Releases are idempotent, including after branch replacement.
  expect(h.press("\x04")).toBe(false);
  expect(h.press("\x15")).toBe(false);
  expect(h.scroll.scrollTop).toBe(start);
  releaseNew();
  releaseOld();
  expect(h.press("\x04")).toBe(true);
  const after = h.scroll.scrollTop;
  expect(after).toBeGreaterThan(start);
  expect(h.press("\x15")).toBe(true);
  expect(h.scroll.scrollTop).toBeLessThan(after);
  viewport.end();
  expect(h.keyHandlers.size).toBe(0);
});

test("manual scrolling is not overwritten by rerenders or resizing away from the start", async () => {
  const h = setup(longPlan);
  const result = h.run();
  await h.settle();
  const jump = vi.spyOn(h.scroll, "scrollTo");
  h.scroll.scrollBy(9);
  const position = h.scroll.scrollTop;
  await h.settle();
  expect(h.scroll.scrollTop).toBe(position);
  h.terminal.columns = 48;
  h.terminal.rows = 40;
  await h.settle();
  expect(h.scroll.scrollTop).toBe(position);
  expect(jump).not.toHaveBeenCalled();
  h.choose();
  await result;
});

test("effort arrows keep the same picker, selected row and transcript position", async () => {
  const h = setup(longPlan);
  const result = h.run();
  await h.settle();
  h.scroll.scrollBy(9);
  await h.settle();
  const position = h.scroll.scrollTop;
  const picker = h.picker();
  const before = picker.render(64).map(stripTerminalSequences).join("\n");
  expect(before).toContain("→ Yes, implement");
  expect(before).toContain("Effort: medium");
  const jump = vi.spyOn(h.scroll, "scrollTo");
  picker.handleInput?.("\x1b[C");
  await h.settle();
  expect(h.picker()).toBe(picker);
  expect(h.scroll.scrollTop).toBe(position);
  expect(jump).not.toHaveBeenCalled();
  const after = picker.render(64).map(stripTerminalSequences).join("\n");
  expect(after).toContain("→ Yes, implement");
  expect(after).not.toContain("Effort: medium");
  picker.handleInput?.("\x1b[D");
  await h.settle();
  expect(h.scroll.scrollTop).toBe(position);
  expect(picker.render(64).map(stripTerminalSequences).join("\n")).toContain("Effort: medium");
  h.choose();
  await result;
  expect(h.keyHandlers.size).toBe(0);
  expect(h.widgets().size).toBe(0);
});

test("a short plan stays inline below the chat, unpadded, through resizes", async () => {
  const h = setup("# Beginning of plan\n\nDo it.");
  const result = h.run();
  let layout = await h.settle();
  const check = () => {
    expect(h.scroll.isFollowingEnd).toBe(true);
    expect(h.card.render(h.scroll.getContentWidth(h.terminal.columns)).length).toBeLessThan(
      h.scroll.viewportHeight - 4,
    );
    const screen = layout.lines.join("\n");
    expect(screen).toContain("Plan review");
    expect(screen).toContain("Beginning of plan");
    expect(screen).toContain("Implement this plan?");
  };
  check();
  h.terminal.columns = 31;
  layout = await h.settle();
  check();
  h.terminal.rows = 55;
  layout = await h.settle();
  check();
  h.choose();
  await result;
});

test("editing returns to the start of the revised plan", async () => {
  const h = setup(longPlan);
  h.ctx.ui.editor = async () => "# Revised plan\n\nSmaller.";
  const result = h.run();
  await h.settle();
  h.scroll.scrollBy(12);
  h.choose(1); // Edit the plan first, without a gate installed.
  await Promise.resolve();
  const layout = await h.settle();
  // The revision is short: it sits inline at the end, all of it in view.
  expect(h.scroll.isFollowingEnd).toBe(true);
  expect(layout.lines.join("\n")).toContain("Revised plan");
  expect(h.picker().render(64).map(stripTerminalSequences).join("\n")).toContain("→ Edit the plan");
  h.picker().handleInput?.("\x1b[A");
  h.picker().handleInput?.("\x1b[A");
  h.choose();
  await result;
});

test.each(["escape", "keep", "compact", "abort"])(
  "%s closes review, clears queued jumps and restores follow",
  async (ending) => {
    const h = setup(longPlan);
    const abort = new AbortController();
    const definition = h.mock.tools.find((tool) => tool.name === EXIT_TOOL) as unknown as ToolDefinition;
    const result = definition.execute(
      "review-id",
      {},
      abort.signal,
      (update) => {
        h.card.updateResult({ ...update, isError: false }, true);
      },
      h.ctx,
    );
    // ui.custom installs its component asynchronously, unlike the SDK selector.
    await Promise.resolve();
    h.frame(); // Leave an anchor microtask queued while the user dismisses review.
    if (ending === "escape") h.picker().handleInput?.("\x1b");
    else if (ending === "abort") abort.abort();
    else if (ending === "keep") h.choose(3, "No, keep planning");
    else {
      h.picker().handleInput?.("c"); // Compact to the plan.
      h.choose(0, "Yes, implement");
    }
    const final = await result;
    h.card.updateResult({ ...final, isError: false }, false);
    await h.settle();
    expect(h.widgets().size).toBe(0);
    expect(h.scroll.isFollowingEnd).toBe(true);
  },
);

test("a thrown dialog error releases review resources", async () => {
  const h = setup(longPlan);
  h.ctx.ui.custom = async () => {
    throw new Error("dialog failed");
  };
  await expect(h.run()).rejects.toThrow("dialog failed");
  await h.settle();
  expect(h.widgets().size).toBe(0);
  expect(h.scroll.isFollowingEnd).toBe(true);
  const viewport = new PlanReviewViewport();
  viewport.begin(h.ctx, "review-id");
  viewport.wrap("review-id", new Text("pending", 0, 0)).render(64);
  viewport.end();
  await Promise.resolve();
  expect(h.widgets().size).toBe(0);
});

test("tool-call identity skips earlier plans and an optional top overlay leaves review visible", async () => {
  const h = setup(longPlan, "hidden");
  const old = new ToolExecutionComponent(
    EXIT_TOOL,
    "earlier-id",
    {},
    {},
    undefined,
    createInteractiveTuiReference(() => h.renderer),
    "/fixture",
  );
  old.updateResult({ content: [{ type: "text", text: longPlan }], isError: false }, false);
  h.chat.children.splice(1, 0, old);
  const overlay = h.renderer.showOverlay(new Text("Pinned user prompt", 0, 0), {
    anchor: "top-left",
    row: 0,
    col: 0,
    width: "100%",
    nonCapturing: true,
  });
  const result = h.run();
  const layout = await h.settle();
  expect(h.scroll.scrollTop).toBe(h.top());
  expect(layout.lines[2]).toContain("Plan review");
  overlay.hide();
  h.choose();
  await result;
});

test("session shutdown is idempotent and stops queued anchoring", async () => {
  const h = setup("# Plan\n\nShort.");
  const result = h.run();
  h.frame();
  for (const handler of h.mock.events.get("session_shutdown") ?? []) {
    await handler({ type: "session_shutdown", reason: "reload" }, h.ctx);
  }
  await h.settle();
  expect(h.widgets().size).toBe(0);
  expect(h.scroll.isFollowingEnd).toBe(true);
  h.choose();
  await result;
  expect(h.widgets().size).toBe(0);
});

test("a replaced SDK renderer is not scrolled by stale review work or cleanup", async () => {
  const h = setup(longPlan);
  const result = h.run();
  h.frame(); // Queue the old review's jump.
  const next = new TuiAltScreen(h.terminal);
  vi.spyOn(next, "requestRender").mockImplementation(() => {});
  const nextDocument = new Container();
  nextDocument.addChild(new Text("New session\n".repeat(100), 0, 0));
  const nextScroll = new ScrollView(nextDocument, { primary: true, follow: "end" });
  const nextRoot = new VStack([{ component: nextScroll, basis: 0, grow: 1 }]);
  next.setLayoutRoot(nextRoot);
  renderLayoutFrame(nextRoot, 64, 35, () => {});
  nextScroll.scrollTo(10, { disableFollow: true });
  h.replaceRenderer(next);
  await Promise.resolve();
  h.choose();
  await result;
  expect(nextScroll.scrollTop).toBe(10);
  expect(nextScroll.isFollowingEnd).toBe(false);
  expect(h.widgets().size).toBe(0);
});

test.each(["rpc", "regular", "unsupported"])(
  "%s presentation stays unpadded and does not attempt scrolling",
  (mode) => {
    const viewport = new PlanReviewViewport();
    const scrollTo = vi.fn();
    const setWidget = vi.fn((_key: string, factory?: (tui: unknown) => Component) => {
      factory?.({ mode: mode === "regular" ? "regular" : "fullscreen", terminal: { rows: 40 }, scrollTo });
    });
    const ctx = createMockContext({ mode: mode === "rpc" ? "rpc" : "tui", hasUI: true }).ctx as ExtensionContext;
    ctx.ui.setWidget = setWidget as ExtensionContext["ui"]["setWidget"];
    viewport.begin(ctx, "review-id");
    expect(
      viewport
        .wrap("review-id", new Text("plan", 0, 0))
        .render(40)
        .map((line) => line.trim()),
    ).toEqual(["plan"]);
    viewport.end();
    expect(scrollTo).not.toHaveBeenCalled();
    if (mode === "rpc") expect(setWidget).not.toHaveBeenCalled();
  },
);
