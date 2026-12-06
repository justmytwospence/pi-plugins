import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import nextPrompt, { statusLines, traceLines } from "../src/index.ts";
import { fakeJev, harness } from "./harness.ts";
import { projectConfigFile } from "../src/project-config.ts";

const PROMPT = "/marimo new examples/viewer-demo.py";

async function notification(s: Awaited<ReturnType<typeof setup>>, args = "status") {
  await s.h.commands.get("next-prompt").handler(args, s.ctx);
  return s.ctx.ui.notes.at(-1)!.message as string;
}

const eventNumbers = (message: string) => [...message.matchAll(/^(\d+)\. /gm)].map(match => Number(match[1]));

test.each([46, 120])("status and trace wrap safely at %i columns without render side effects", async width => {
  const s = await setup({ ghost: true });
  s.ctx.ui.tui.terminal.columns = width;
  await s.h.emit("agent_start", {}, s.ctx);
  const pending = s.execute("PRIVATE_PROMPT 日本語");
  const original = s.ctx.ui.editor.render;
  const render = vi.spyOn(s.ctx.ui.editor, "render");
  const widget = vi.spyOn(s.ctx.ui, "widgetLines");
  const before = s.diagnostics();
  const status = await notification(s, "");
  const trace = await notification(s, "trace");
  expect(statusLines(before)).toHaveLength(8);
  for (const text of [status, trace]) {
    expect(text).not.toMatch(/PRIVATE|日本語|\{|\}|true|false/);
    // Pi's notification reserves a column on either side before it wraps.
    for (const line of text.split("\n")) expect(visibleWidth(line)).toBeLessThanOrEqual(width - 2);
  }
  expect(render).not.toHaveBeenCalled();
  expect(widget).not.toHaveBeenCalled();
  expect(s.diagnostics()).toEqual(before);
  render.mockRestore();
  expect(s.ctx.ui.editor.render).toBe(original);
  s.render();
  expectDisplayed(await pending, "PRIVATE_PROMPT 日本語", true);
  expect(s.ctx.ui.editorWrites).toEqual([]);
});

test("status labels pending, ready, suspended, accepted and queued offers without text", async () => {
  const s = await setup();
  expect(await notification(s)).toContain("Offer: none");
  await s.h.emit("agent_start", {}, s.ctx);
  const pending = s.execute();
  const awaitingRender = await notification(s);
  expect(awaitingRender).toContain("awaiting render");
  expect(awaitingRender).toContain("acceptance: not ready");
  s.render();
  await pending;
  expect(await notification(s)).toContain("Turn: busy");
  expect(await notification(s)).toContain("acceptance: ready");
  await s.settle();
  s.render();
  expect(await notification(s)).toContain("acceptance: ready");
  s.ctx.ui.focus({});
  s.render();
  expect(await notification(s)).toContain("Offer: suspended");
  s.ctx.ui.focus(s.ctx.ui.editor);
  s.render();
  expect(s.ctx.ui.press(TAB)).toBe(true);
  const accepted = await notification(s);
  expect(accepted).toContain("Last explicit: accepted");
  expect(accepted).toContain("acceptance: not ready");
  expectQueued(await s.execute("PRIVATE_NEW_PROMPT"), "PRIVATE_NEW_PROMPT");
  const queued = await notification(s);
  expect(queued).toContain("Offer: concealed");
  expect(queued).toContain("prompt queued behind draft");
  expect(queued).toContain("acceptance: not ready");
  expect(queued).not.toMatch(/marimo|viewer-demo|PRIVATE/);
});

test.each([
  { jevEnabled: false, expected: "vet disabled (shown)" },
  { jevEnabled: true, expected: "vet unavailable (shown)" },
])("status distinguishes unvetted fail-open offers from classifier approval: $expected", async ({ jevEnabled, expected }) => {
  const s = await setup({ jevEnabled, context: { modelRegistry: undefined } });
  await s.h.emit("agent_start", {}, s.ctx);
  await s.h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Done.\n<next>PRIVATE_SUGGESTION</next>" }] } }, s.ctx);
  await s.settle();
  expect((await notification(s)).replace(/\s+/g, " ")).toContain(expected);
  expect(await notification(s)).not.toContain("PRIVATE_SUGGESTION");
});

test("pure formatters keep old observation identities and handle empty history", async () => {
  const s = await setup({ ghost: true });
  await s.h.emit("agent_start", {}, s.ctx);
  await s.offer();
  await s.settle();
  s.render();
  const info = s.diagnostics();
  const priorId = info.state.offerId!;
  info.state.offerId = priorId + 100;
  info.explicit = `prompt #${info.state.offerId} awaiting render`;
  const lines = statusLines(info);
  expect(lines).toHaveLength(8);
  expect(lines[1]).toContain(`#${priorId + 100}`);
  expect(lines[5]).toContain(`before settlement offer #${priorId}/`);
  expect(lines[5]).toContain(`after settlement offer #${priorId}/`);
  expect(lines[5]).toContain("included in component output");
  expect(lines.join("\n")).not.toMatch(/user saw|user accepted|marimo/);
  expect(traceLines({ ...info, trace: [], before: null, after: null }, 1)).toEqual([
    "next-prompt trace 1/1 (frozen snapshot)", "No events retained.",
    "Render: before settlement: not observed", "Render: after settlement: not observed",
  ]);
});

test("trace paging is newest-first, chronological, bounded and frozen through navigation input", async () => {
  const s = await setup({ ghost: true });
  for (let i = 0; i < 10; i++) {
    await s.h.emit("agent_start", {}, s.ctx);
    await s.offer(`PRIVATE_${i}`);
    await s.h.emit("input", { text: "PRIVATE_DRAFT" }, s.ctx);
  }
  expect(s.diagnostics().trace).toHaveLength(32);
  const newest = await notification(s, "trace");
  const older = await notification(s, "trace 2");
  expect(eventNumbers(newest)).toEqual([29, 30, 31, 32]);
  expect(eventNumbers(older)).toEqual([25, 26, 27, 28]);
  expect(newest).toContain("older: /next-prompt trace 2");
  for (let i = 0; i < 40; i++) await s.h.emit("input", { text: "/next-prompt trace 2" }, s.ctx);
  expect(await notification(s, "trace 1")).toBe(newest);
  expect(await notification(s, "trace 2")).toBe(older);
  expect(eventNumbers(await notification(s, "trace 8"))).toEqual([1, 2, 3, 4]);
  expect(await notification(s, "trace 8")).not.toContain("older:");
  for (const arg of ["trace 0", "trace -1", "trace 1.5", "trace NaN", "trace 1 extra"]) {
    expect(await notification(s, arg)).toContain("Usage:");
    expect(s.ctx.ui.notes.at(-1)!.type).toBe("warning");
  }
  for (const arg of ["trace 9", "trace 9007199254740992"]) expect(await notification(s, arg)).toContain("out of range: 1–8");
  const refreshed = await notification(s, "trace");
  expect(refreshed).not.toBe(newest);
  expect(refreshed).not.toMatch(/PRIVATE|marimo|viewer-demo/);
  await s.h.emit("session_start", {}, s.ctx);
  const fresh = await notification(s, "trace 1");
  expect(eventNumbers(fresh)).toEqual([1, 2]);
  expect(fresh).toContain("session_start");
  expect(fresh).not.toContain("acknowledge");
  expect(await notification(s, "trace 2")).toContain("out of range: 1–1");
});

test("automatic tag diagnostics never echo the vetted suggestion or request", async () => {
  const s = await setup();
  await s.h.emit("before_agent_start", { prompt: "PRIVATE_REQUEST", systemPromptOptions: { sections: {} } }, s.ctx);
  await s.h.emit("agent_start", {}, s.ctx);
  await s.h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "PRIVATE_ANSWER\n<next>PRIVATE_SUGGESTION</next>" }] } }, s.ctx);
  await s.settle();
  expect(s.jev.calls).toHaveLength(1);
  for (const arg of ["status", "trace"]) expect(await notification(s, arg)).not.toMatch(/PRIVATE|suggestion.*:/);
  expect(s.jev.calls).toHaveLength(1);
});

test("a first numbered trace captures a snapshot and completions advertise trace", async () => {
  const s = await setup();
  const first = await notification(s, "trace 1");
  await s.h.emit("input", {}, s.ctx);
  expect(await notification(s, "trace 1")).toBe(first);
  expect(s.h.commands.get("next-prompt").getArgumentCompletions("tr")).toEqual(expect.arrayContaining([
    { value: "trace", label: "trace" },
  ]));
  expect(await notification(s, "unexpected")).toContain("trace [page]");
});
// The factory's read-only scalar view keeps lifecycle assertions independent of notification wording.
async function lifecycle(s: Awaited<ReturnType<typeof setup>>) {
  await s.h.commands.get("next-prompt").handler("status", s.ctx);
  return s.diagnostics();
}

test.each([false, true])("status does not render a pending prompt or create a receipt (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  const pending = s.execute();
  const render = vi.spyOn(s.ctx.ui.editor, "render");
  const info = await lifecycle(s);
  expect(render).not.toHaveBeenCalled();
  expect(info.before).toBeNull();
  expect(info.after).toBeNull();
  expect(info.trace.some((event: any) => event.event === "acknowledge")).toBe(false);
  s.render();
  expectDisplayed(await pending, PROMPT, ghost);
});

test.each(["dialog", "sidebar"])("transient %s focus after receipt has a concrete hide cause, not proof of post-turn visibility", async focus => {
  for (const ghost of [false, true]) {
    const s = await setup({ ghost });
    await s.h.emit("agent_start", {}, s.ctx);
    expectDisplayed(await s.offer(), PROMPT, ghost);
    // Both surfaces are non-main focus, but no component names or text enter diagnostics.
    const other = focus === "sidebar"
      ? { [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded", getText: () => "PRIVATE_SIDEBAR" }
      : { render: () => ["PRIVATE_DIALOG"] };
    s.ctx.ui.focus(other);
    s.render();
    await Promise.resolve(); // Existing ownership policy clears explicit offers on focus loss.
    s.ctx.ui.focus(s.ctx.ui.editor);
    await s.settle();
    s.render();
    const info = await lifecycle(s);
    expect(info.before).toMatchObject({ visible: false, reason: "main editor lost focus", busy: true });
    expect(info.after).toBeNull();
    expect(info.trace).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "acknowledge" }),
      expect.objectContaining({ event: "hide", reason: "main editor lost focus" }),
    ]));
    expect(JSON.stringify(info)).not.toMatch(/PRIVATE|marimo|viewer-demo/);
    expect(s.ctx.ui.press(TAB)).toBe(false);
  }
});

test.each([false, true])("later agent run is a separate named removal after post-settlement prompt output (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  await s.h.emit("agent_start", {}, s.ctx);
  await s.offer();
  await s.h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Final answer" }] } }, s.ctx);
  s.render();
  await s.settle();
  expect((await lifecycle(s)).after).toBeNull();
  s.render();
  expect((await lifecycle(s)).after).toMatchObject({ visible: true, settled: true, busy: false });
  await s.h.emit("agent_start", {}, s.ctx);
  const info = await lifecycle(s);
  const ack = info.trace.findIndex((event: any) => event.event === "acknowledge");
  const removal = info.trace.findIndex((event: any, i: number) => i > ack && event.event === "hide" && event.reason === "agent_start");
  expect(removal).toBeGreaterThan(ack);
  if (ghost) expect(info.trace).toContainEqual(expect.objectContaining({ event: "patch-removal", reason: "agent_start" }));
  expect(s.ctx.ui.press(TAB)).toBe(false);
});

const TAB = "\t";
const RIGHT = "\x1b[C";
const roots: string[] = [];
const shutdowns: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Deliberately no interactive-shell listener: ordinary and slash prompts need no shell plugin.
async function setup(options: {
  ghost?: boolean;
  maxChars?: number;
  enabled?: boolean;
  jevEnabled?: boolean;
  jevProbability?: number;
  context?: Record<string, unknown>;
  attach?: boolean;
} = {}) {
  vi.useFakeTimers();
  const cwd = mkdtempSync(join(tmpdir(), "offer-prompt-"));
  roots.push(cwd);
  vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "agent"));
  const configFile = projectConfigFile(cwd, "next-prompt.json");
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify({
    ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
    ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
    ...(options.jevEnabled === undefined ? {} : { jev: { enabled: options.jevEnabled } }),
  }));
  const h = harness();
  // A veto by default: explicit offers must bypass classification, not merely fail open.
  const jev = fakeJev(() => ({ useful: { type: "bool", probability: options.jevProbability ?? 0 } }));
  const sendUserMessage = vi.fn();
  const executeCommand = vi.fn();
  Object.assign(h.pi, { sendUserMessage, executeCommand });
  const diagnostics = nextPrompt(h.pi);
  const ctx = h.ctx({ cwd, modelRegistry: jev.registry, ...options.context });
  if (options.ghost) ctx.ui.editor.render = () => ["\x1b[7m \x1b[0m"];
  if (options.attach !== false) await h.emit("session_start", {}, ctx);
  shutdowns.push(() => h.emit("session_shutdown", {}, ctx));
  const tool = h.tools.get("offer_prompt");
  const execute = (text = PROMPT, signal?: AbortSignal) => tool.execute("prompt-call", { text }, signal, undefined, ctx);
  const terminal = (command = "true") => h.tools.get("offer_terminal").execute("terminal-call", { command }, undefined, undefined, ctx);
  const render = (width = 200) => options.ghost ? ctx.ui.renderEditor(width) : ctx.ui.widgetLines("next-prompt", width);
  const offer = async (text = PROMPT) => { const pending = execute(text); render(); return await pending; };
  const settle = async (outcome = "completed") => {
    await h.emit("agent_before_settle", { outcome }, ctx);
    await h.emit("agent_settled", {}, ctx);
  };
  return { h, ctx, jev, tool, execute, terminal, render, offer, settle, sendUserMessage, executeCommand, diagnostics };
}

function expectBlocked(result: any, reason?: string) {
  expect(result.details).toMatchObject({ status: "blocked", kind: "prompt" });
  expect(result.details.reason).toEqual(expect.any(String));
  expect(result.details.reason.length).toBeGreaterThan(0);
  if (reason) expect(result.details.reason).toContain(reason);
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([{ type: "text", text: `Prompt suggestion blocked: ${result.details.reason}` }]);
}

function expectDisplayed(result: any, text: string, ghost = false) {
  expect(result.details).toEqual({ status: "displayed", kind: "prompt", text, surface: ghost ? "ghost" : "widget", acceptAfterTurn: false });
  expect(result.isError).not.toBe(true);
  expect(result.content).toEqual([{
    type: "text",
    text: `Displayed editable suggestion: ${text}\nThe user can accept it; do not explain how. Nothing was submitted.`,
  }]);
}

function expectQueued(result: any, text = PROMPT, reason = "editor contains a draft") {
  expect(result.details).toEqual({ status: "queued", kind: "prompt", text, reason });
  expect(result.isError).toBeUndefined();
  expect(result.content).toEqual([{
    type: "text",
    text: `Queued editable suggestion: ${text}\nThe user's draft is unchanged; the suggestion appears once the editor is empty. Do not explain how to accept it. Nothing was submitted.`,
  }]);
}

function expectNoSubmission(s: Awaited<ReturnType<typeof setup>>) {
  expect(s.sendUserMessage).not.toHaveBeenCalled();
  expect(s.executeCommand).not.toHaveBeenCalled();
  expect(s.h.messages).toEqual([]);
}

test("registers the model-only exact-text prompt tool and verified-handoff guidance", async () => {
  const { tool } = await setup();
  expect(tool.name).toBe("offer_prompt");
  expect(tool.exposure).toBe("model-only");
  expect(tool.label).toBe("Offer prompt");
  expect(tool.description).toBe("Offer an editable prompt or Pi slash command, never submit it. Returns queued behind an existing draft; otherwise waits up to one second for render acknowledgement and returns displayed or a concrete blocker.");
  expect(tool.parameters.properties.text).toMatchObject({ type: "string", minLength: 1 });
  expect(tool.parameters.required).toContain("text");
  const guidelines = tool.promptGuidelines.join(" ");
  expect(guidelines).toContain("offer_prompt");
  expect(guidelines).toContain("status displayed");
  expect(guidelines).toMatch(/queued/i);
  expect(guidelines).toMatch(/clear.*stash|stash.*clear/i);
  expect(guidelines).toContain("do not claim it was displayed or inserted");
  expect(guidelines).toContain("do not explain keys");
  expect(guidelines).toContain("drive your own experiment or verification");
  expect(guidelines).not.toContain("Tab/Right");
  expect(guidelines).not.toContain("Wait for the current response to finish");
  expect(guidelines).toMatch(/blocker/i);
  expect(guidelines).toMatch(/secret|credential/i);
});

test.each([false, true])("exact slash-command receipt requires actual output, not mounting/preflight (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  let done = false;
  const pending = s.execute().then((value: any) => { done = true; return value; });
  await Promise.resolve();
  expect(done).toBe(false);
  // Widget factories have already run, or ghost's cursor preflight has already run.
  expect(s.ctx.ui.editorText).toBe("");
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.render()?.join("\n").replace(/\x1b\[[0-9;]*m/g, "")).toContain(PROMPT);
  const result = await pending;
  expectDisplayed(result, PROMPT, ghost);
  expect(s.ctx.ui.editorText).toBe("");
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expectNoSubmission(s);
});

test.each([
  "Please review the changes",
  "Explain  the \"quoted value\" and 'other  value'",
  "/not-a-registered-command one  two",
  "Compare café and 日本語",
])("preserves arbitrary prompt bytes without shell or slash-name validation: %j", async text => {
  const s = await setup();
  expectDisplayed(await s.offer(text), text);
  expect(s.ctx.ui.widgetLines("next-prompt")).toEqual([`→ ${text}  Tab to accept`]);
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([text]);
  expectNoSubmission(s);
});

const invalidTexts = [
  "", " ", "\t", " leading", "trailing ", "\u00a0boundary", "boundary\u00a0",
  "one\ntwo", "one\rtwo", "one\r\ntwo", "one\ttwo", "one\u2028two", "one\u2029two",
  ...Array.from({ length: 32 }, (_, code) => `one${String.fromCharCode(code)}two`),
  ...Array.from({ length: 33 }, (_, code) => `one${String.fromCharCode(0x7f + code)}two`),
];
test.each(invalidTexts)("rejects invalid prompt text without writing or showing: %j", async text => {
  const s = await setup();
  expectBlocked(await s.execute(text));
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expectNoSubmission(s);
});

test.each(["!", "!ls", "!i true", "!!i true", "! ordinary prose"])("rejects every shell-prefixed input with the exact alternate-tool reason: %j", async text => {
  const s = await setup();
  const result = await s.execute(text);
  expectBlocked(result);
  expect(result.details.reason).toBe("Shell-prefixed input is not supported here; use offer_terminal for an interactive shell handoff");
  expect(s.ctx.ui.widgets.size).toBe(0);
});

test("positive maxChars rejects over-limit input instead of truncating, and accepts the exact boundary", async () => {
  const s = await setup({ maxChars: PROMPT.length });
  expectBlocked(await s.execute(`${PROMPT}x`), "maxChars");
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expectDisplayed(await s.offer(), PROMPT);
  expect(s.ctx.ui.press(RIGHT)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(PROMPT);
});

test("unlimited offers retain the full text even when rendered output is clipped", async () => {
  const s = await setup({ maxChars: 0 });
  const text = `Review ${"one  two 'three' ".repeat(100)}end`;
  const pending = s.execute(text);
  expect(s.render(20)?.join("").length).toBeLessThan(text.length);
  expectDisplayed(await pending, text);
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(text);
});

test.each(["disabled", "config-disabled", "rpc-no-ui", "print", "no-ui", "unattached", "focus", "embedded", "autocomplete", "vim-autocomplete", "external"])("concrete blocker protects the editor and ownership (%s)", async mode => {
  const s = await setup({
    enabled: mode === "config-disabled" ? false : undefined,
    attach: mode !== "unattached",
    context: mode === "rpc-no-ui" ? { mode: "rpc", hasUI: false } : mode === "print" ? { mode } : mode === "no-ui" ? { hasUI: false } : {},
  });
  if (mode === "disabled") await s.h.commands.get("next-prompt").handler("off", s.ctx);
  if (mode === "focus") s.ctx.ui.focus({});
  if (mode === "embedded") s.ctx.ui.focus({ [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" });
  if (mode === "autocomplete") s.ctx.ui.editor.isShowingAutocomplete = () => true;
  if (mode === "vim-autocomplete") s.ctx.ui.editor[Symbol.for("pi-plugins.editor-mode.v1")] = () => ({ state: "insert", autocomplete: true });
  if (mode === "external") s.h.pi.events.emit("prompt:offer", { source: "other", text: "external owner text" });
  const result = await s.execute();
  const reason = mode.includes("disabled") ? "disabled"
    : ["rpc-no-ui", "print", "no-ui", "unattached"].includes(mode) ? "UI"
    : mode === "external" ? "another extension" : "focused";
  expectBlocked(result, reason);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  if (mode === "external") {
    expect(s.ctx.ui.press(TAB)).toBe(true);
    expect(s.ctx.ui.editorText).toBe("external owner text");
  } else expect(s.ctx.ui.widgets.size).toBe(0);
  expectNoSubmission(s);
});

test("RPC with hasUI displays offer_prompt on portable surface and publishes entry", async () => {
  const s = await setup({ context: { mode: "rpc", hasUI: true } });
  const result = await s.execute("/reload");
  expect(result.details).toMatchObject({ status: "displayed", kind: "prompt", text: "/reload", surface: "portable" });
  expectNoSubmission(s);
});

test("RPC with hasUI displays offer_terminal as a command offer without a shell", async () => {
  const s = await setup({ context: { mode: "rpc", hasUI: true } });
  const result = await s.terminal("sudo true");
  expect(result.details).toMatchObject({ status: "displayed", kind: "terminal", text: "!i sudo true", surface: "portable" });
  expect(result.isError).not.toBe(true);
  expect(s.h.entries?.filter((e: any) => e.customType === "next-prompt:offer").at(-1)?.data).toEqual({ version: 1, text: "!i sudo true", kind: "command" });
  expectNoSubmission(s);
});

test.each([false, true])("preexisting draft queues exact prompt immediately without mounting or accepting (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  const draft = "PRIVATE_DRAFT  日本語\nsecond line";
  const text = `${PROMPT} one  two '日本語'`;
  s.ctx.ui.edit(draft);
  const original = s.ctx.ui.editor.render;
  const timerCount = vi.getTimerCount();
  expectQueued(await s.execute(text), text);
  expect(vi.getTimerCount()).toBe(timerCount);
  expect(s.ctx.ui.editor.render).toBe(original);
  expect(s.ctx.ui.widgets.size).toBe(0);
  for (const key of [TAB, RIGHT]) expect(s.ctx.ui.press(key)).toBe(false);
  const take: { text?: string } = {};
  s.h.pi.events.emit("prompt:take-next", take);
  expect(take).toEqual({});
  expect(s.ctx.ui.editorText).toBe(draft);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(s.jev.calls).toEqual([]);
  expect(s.diagnostics().offer).toBe("concealed");
  expect(s.diagnostics().ready).toBe(false);
  expectNoSubmission(s);

  // No later key is necessary when deletion or pi-stash clears the editor.
  s.ctx.ui.edit("");
  await vi.advanceTimersByTimeAsync(0);
  expect(s.render()?.join("").replace(/\x1b\[[0-9;]*m/g, "")).toContain(text);
  expect(s.ctx.ui.press(TAB)).toBe(false); // Actual output still needs its ownership recheck.
  await Promise.resolve();
  expectDisplayed(await s.execute(text), text, ghost);
  expect(s.ctx.ui.press(RIGHT)).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([text]);
  expectNoSubmission(s);
});

test.each([false, true])("queued repeats are idempotent before and after clearing, not fake acknowledgements (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  s.ctx.ui.edit("PRIVATE_DRAFT");
  const first = await s.execute();
  expectQueued(first);
  const before = s.diagnostics();
  for (let i = 0; i < 3; i++) expect(await s.execute()).toEqual(first);
  expect(s.diagnostics()).toEqual(before);
  expectBlocked(await s.execute("conflicting prompt"), "different explicit");
  s.h.pi.events.on("interactive-shell:inspect", ({ reply }: any) => reply({ available: true, layout: "inline" }));
  expect((await s.terminal()).details).toMatchObject({ status: "blocked", reason: expect.stringContaining("different explicit") });
  s.h.pi.events.emit("prompt:offer", { source: "other", text: "conflicting external" });
  s.h.pi.events.emit("prompt:offer", { source: "other" });
  expect(s.diagnostics().state.offerId).toBe(before.state.offerId);
  s.ctx.ui.edit("");
  await vi.advanceTimersByTimeAsync(0);
  expectQueued(await s.execute(), PROMPT, "awaiting render acknowledgement");
  expect(s.diagnostics().trace.filter((event: any) => event.event === "create")).toHaveLength(1);
  expect(s.diagnostics().trace.filter((event: any) => event.event === "acknowledge")).toHaveLength(0);
  s.render();
  await Promise.resolve();
  expectDisplayed(await s.execute(), PROMPT, ghost);
  s.ctx.ui.edit("restored draft");
  await vi.advanceTimersByTimeAsync(0);
  expectQueued(await s.execute());
  expect(s.diagnostics().trace.filter((event: any) => event.event === "acknowledge")).toHaveLength(1);
  s.ctx.ui.edit("");
  await vi.advanceTimersByTimeAsync(0);
  s.render();
  await Promise.resolve();
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(PROMPT);
});

test.each([false, true])("queued prompt outlives a render deadline and releases its original abort listener (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  const controller = new AbortController();
  s.ctx.ui.edit("draft");
  expectQueued(await s.execute(PROMPT, controller.signal));
  controller.abort(); // The successful queued receipt has already completed the call.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(s.diagnostics().offer).toBe("concealed");
  s.ctx.ui.setEditorText("");
  await vi.advanceTimersByTimeAsync(0);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  s.render();
  await Promise.resolve();
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual(["", PROMPT]);
});

test.each([false, true])("live draft arrival completes a pending prompt waiter without any render (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  const pending = s.execute();
  const render = vi.spyOn(s.ctx.ui.editor, "render");
  const widget = vi.spyOn(s.ctx.ui, "widgetLines");
  s.ctx.ui.edit("PRIVATE_DRAFT before output");
  expectQueued(await pending);
  expect(render).not.toHaveBeenCalled();
  expect(widget).not.toHaveBeenCalled();
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.diagnostics().trace.filter((event: any) => event.event === "acknowledge")).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  s.ctx.ui.edit("");
  await vi.advanceTimersByTimeAsync(0);
  s.render();
  await Promise.resolve();
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([PROMPT]);
  expectNoSubmission(s);
});

test.each([false, true])("draft before first output or between output and acknowledgement queues and later acknowledges once (ghost=%s)", async ghost => {
  for (const rendered of [false, true]) {
    const s = await setup({ ghost });
    const controller = new AbortController();
    const pending = s.execute(PROMPT, controller.signal);
    if (rendered) s.render();
    // Direct writes deliberately bypass onChange to exercise renderer/acknowledgement guards.
    s.ctx.ui.editorText = "PRIVATE_RACING_DRAFT";
    if (!rendered) expect(s.render()?.join("") ?? "").not.toContain("marimo");
    expectQueued(await pending);
    expect(s.diagnostics().trace.filter((event: any) => event.event === "acknowledge")).toHaveLength(0);
    expect(s.ctx.ui.editorText).toBe("PRIVATE_RACING_DRAFT");
    expect(s.ctx.ui.editorWrites).toEqual([]);
    expect(s.ctx.ui.widgets.size).toBe(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    s.ctx.ui.setEditorText("");
    await vi.advanceTimersByTimeAsync(0);
    const before = s.diagnostics();
    await notification(s);
    expect(s.diagnostics()).toEqual(before);
    expect(s.diagnostics().ready).toBe(false);
    s.render();
    await Promise.resolve();
    expectDisplayed(await s.execute(), PROMPT, ghost);
    for (let i = 0; i < 5; i++) s.render();
    expect(s.diagnostics().trace.filter((event: any) => event.event === "acknowledge")).toHaveLength(1);
    expect(s.ctx.ui.press(TAB)).toBe(true);
    expectNoSubmission(s);
  }
});

test.each([false, true])("concealed queued diagnostics are text-free and cannot render or acknowledge (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  s.ctx.ui.edit("PRIVATE_DRAFT");
  expectQueued(await s.execute("PRIVATE_PROMPT"), "PRIVATE_PROMPT");
  await vi.advanceTimersByTimeAsync(0);
  const editorRender = vi.spyOn(s.ctx.ui.editor, "render");
  const widgetRender = vi.spyOn(s.ctx.ui, "widgetLines");
  const before = s.diagnostics();
  expect(statusLines(before)).toHaveLength(8);
  for (const args of ["status", "trace"]) expect(await notification(s, args)).not.toMatch(/PRIVATE|marimo|viewer-demo/);
  expect(s.diagnostics()).toEqual(before);
  expect(editorRender).not.toHaveBeenCalled();
  expect(widgetRender).not.toHaveBeenCalled();
  expect(before.explicit).toMatch(/queued|concealed/);
  expect(before.lastExplicit).toBe("prompt queued behind draft");
  expect(before.trace.length).toBeLessThanOrEqual(32);
  expect(before.trace.filter((event: any) => event.event === "acknowledge")).toEqual([]);
  expect(s.ctx.ui.editorWrites).toEqual([]);
});

test.each(["input", "session_tree", "model_select", "session_compact", "session_shutdown", "session_start", "user_bash", "agent_start", "prompt:clear", "off"])("reset drops queued ownership and stale clear cannot reveal it (%s)", async event => {
  const s = await setup();
  s.ctx.ui.edit("draft");
  expectQueued(await s.execute());
  s.ctx.ui.edit(""); // Reconciliation is scheduled, but the reset wins this stack.
  if (event === "prompt:clear") s.h.pi.events.emit(event, {});
  else if (event === "off") await s.h.commands.get("next-prompt").handler("off", s.ctx);
  else await s.h.emit(event, {}, s.ctx);
  await vi.advanceTimersByTimeAsync(0);
  expect(s.render()).toBeUndefined();
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.diagnostics().state.offerId).toBeNull();
  expect(s.ctx.ui.editorWrites).toEqual([]);
});

test.each(["Final without tag", "Done\n<next>Conflicting automatic suggestion</next>"])("queued explicit prompt survives successful settlement over automatic tags: %j", async text => {
  const s = await setup();
  await s.h.emit("agent_start", {}, s.ctx);
  s.ctx.ui.edit("PRIVATE_DRAFT");
  expectQueued(await s.execute());
  await s.h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text }] } }, s.ctx);
  await s.settle();
  expect(s.jev.calls).toEqual([]);
  expect(s.diagnostics().offer).toBe("concealed");
  expect(s.ctx.ui.editorText).toBe("PRIVATE_DRAFT");
  s.ctx.ui.setEditorText("");
  await vi.advanceTimersByTimeAsync(0);
  s.render();
  await Promise.resolve();
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(PROMPT);
});

test.each(["failed", "aborted", "error", undefined])("unsuccessful or unobserved settlement drops a queued prompt (%s)", async outcome => {
  const s = await setup();
  await s.h.emit("agent_start", {}, s.ctx);
  s.ctx.ui.edit("draft");
  expectQueued(await s.execute());
  if (outcome !== undefined) await s.h.emit("agent_before_settle", { outcome }, s.ctx);
  await s.h.emit("agent_settled", {}, s.ctx);
  s.ctx.ui.edit("");
  await vi.advanceTimersByTimeAsync(0);
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.diagnostics().state.offerId).toBeNull();
  expect(s.jev.calls).toEqual([]);
});

test.each(["dialog", "embedded", "autocomplete"])("queued ownership still invalidates on non-draft focus loss (%s)", async focus => {
  const s = await setup();
  s.ctx.ui.edit("draft");
  expectQueued(await s.execute());
  s.ctx.ui.edit("");
  await vi.advanceTimersByTimeAsync(0);
  if (focus === "autocomplete") s.ctx.ui.editor.isShowingAutocomplete = () => true;
  else s.ctx.ui.focus(focus === "embedded" ? { [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" } : {});
  s.ctx.ui.press("x");
  await vi.advanceTimersByTimeAsync(0);
  s.ctx.ui.editor.isShowingAutocomplete = () => false;
  s.ctx.ui.focus(s.ctx.ui.editor);
  s.ctx.ui.edit("");
  await vi.advanceTimersByTimeAsync(0);
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.press(TAB)).toBe(false);
});

test.each(["!i true", " leading", "line\nbreak", `${PROMPT} over limit`])("invalid prompt remains blocked behind a draft: %j", async text => {
  const s = await setup({ maxChars: PROMPT.length });
  s.ctx.ui.edit("private draft");
  expectBlocked(await s.execute(text));
  expect(s.diagnostics().state.offerId).toBeNull();
  expect(s.ctx.ui.editorText).toBe("private draft");
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(s.jev.calls).toEqual([]);
});

test("an unavailable shell inspector is never consulted by prompt offers", async () => {
  const s = await setup();
  const inspect = vi.fn(({ reply }: any) => reply({ available: false, layout: "unsupported", reason: "shell unavailable" }));
  const probe = vi.fn();
  s.h.pi.events.on("interactive-shell:inspect", inspect);
  s.h.pi.events.on("interactive-shell:probe", probe);
  expectDisplayed(await s.offer(), PROMPT);
  expect(inspect).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(PROMPT);
  expectNoSubmission(s);
});

test("render deadline is one second, and timeout removes the owned offer", async () => {
  const s = await setup();
  let done = false;
  const pending = s.execute().then((result: any) => { done = true; return result; });
  await vi.advanceTimersByTimeAsync(999);
  expect(done).toBe(false);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expectBlocked(await pending, "one second");
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.render()).toBeUndefined();
  // Timeout releases ownership for a fresh call.
  expectDisplayed(await s.offer("Try again"), "Try again");
});

test.each([false, true])("aborted calls clear pending offers and never leave an acceptance path (already aborted=%s)", async already => {
  const s = await setup({ ghost: true });
  const original = s.ctx.ui.editor.render;
  const controller = new AbortController();
  if (already) controller.abort();
  const pending = s.execute(PROMPT, controller.signal);
  if (!already) controller.abort();
  expectBlocked(await pending, "aborted");
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.editor.render).toBe(original);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expectDisplayed(await s.offer("Fresh offer"), "Fresh offer", true);
});

test("successful acknowledgement cancels its deadline and abort listener", async () => {
  const s = await setup();
  const controller = new AbortController();
  const pending = s.execute(PROMPT, controller.signal);
  s.render();
  expectDisplayed(await pending, PROMPT);
  controller.abort();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(PROMPT);
});

test("pending duplicates cannot acknowledge themselves; rendered same-kind duplicates are idempotent", async () => {
  const s = await setup();
  const pending = s.execute();
  expectBlocked(await s.execute(), "awaiting render");
  s.render();
  const first = await pending;
  expectDisplayed(first, PROMPT);
  expect(await s.execute()).toEqual(first);
  await s.h.commands.get("next-prompt").handler("status", s.ctx);
  expect(s.ctx.ui.notes.at(-1).message).toContain("prompt");
  expect(s.ctx.ui.notes.at(-1).message).toContain("rendered");
  expect(s.ctx.ui.notes.at(-1).message).toContain("displayed (widget)");
  expectBlocked(await s.execute("Different text"), "different explicit");
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(PROMPT);
});

test.each(["prompt", "terminal"])("cross-tool conflicts preserve the first explicit owner (%s first)", async kind => {
  const s = await setup();
  s.h.pi.events.on("interactive-shell:inspect", ({ reply }: any) => reply({ available: true, layout: "inline" }));
  const accepted = vi.fn();
  s.h.pi.events.on("interactive-shell:suggestion-accepted", accepted);
  const pending = kind === "prompt" ? s.execute() : s.terminal();
  const conflict = kind === "prompt" ? await s.terminal() : await s.execute();
  expect(conflict.details).toMatchObject({ status: "blocked", reason: expect.stringContaining("different explicit") });
  s.render();
  const first = await pending;
  expect(first.details).toMatchObject({ status: "displayed", kind, text: kind === "prompt" ? PROMPT : "!i true" });
  const laterConflict = kind === "prompt" ? await s.terminal() : await s.execute();
  expect(laterConflict.details.status).toBe("blocked");
  // An external source must not steal or withdraw an explicit tool's offer either.
  s.h.pi.events.emit("prompt:offer", { source: "other", text: "replacement" });
  s.h.pi.events.emit("prompt:offer", { source: "other" });
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(kind === "prompt" ? PROMPT : "!i true");
  expect(accepted.mock.calls).toEqual(kind === "prompt" ? [] : [[{ text: "!i true" }]]);
  expectNoSubmission(s);
});

test.each([false, true])("focus invalidation before actual output never acknowledges (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  const pending = s.execute();
  s.ctx.ui.focus({});
  s.render();
  expectBlocked(await pending, "focus");
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(s.diagnostics().trace.filter((event: any) => event.event === "acknowledge")).toEqual([]);
});

test.each([false, true])("queued acknowledgement rechecks focus, generation and abort (ghost=%s)", async ghost => {
  for (const change of ["focus", "generation", "abort"]) {
    const s = await setup({ ghost });
    const controller = new AbortController();
    const pending = s.execute(PROMPT, controller.signal);
    s.render(); // Observation queues acknowledgement; it is not yet a success receipt.
    if (change === "focus") s.ctx.ui.focus({});
    if (change === "generation") s.h.pi.events.emit("prompt:clear", {});
    if (change === "abort") controller.abort();
    expectBlocked(await pending);
    expect(s.ctx.ui.widgets.size).toBe(0);
    expect(s.ctx.ui.editorWrites).toEqual([]);
    if (change === "generation") {
      expectDisplayed(await s.offer("New generation"), "New generation", ghost);
      expect(s.ctx.ui.press(TAB)).toBe(true);
      expect(s.ctx.ui.editorText).toBe("New generation");
    }
  }
});

test.each(["input", "session_tree", "model_select", "session_compact", "session_shutdown", "session_start", "user_bash", "agent_start", "prompt:clear", "off"])("reset settles an outstanding render waiter and drops ownership (%s)", async event => {
  const s = await setup();
  const pending = s.execute();
  if (event === "prompt:clear") s.h.pi.events.emit(event, {});
  else if (event === "off") await s.h.commands.get("next-prompt").handler("off", s.ctx);
  else await s.h.emit(event, {}, s.ctx);
  expectBlocked(await pending);
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.ctx.ui.editorWrites).toEqual([]);
});

const acceptanceCases = [false, true].flatMap(ghost => [TAB, RIGHT].flatMap(key =>
  ["acknowledged", "agent_end", "agent_before_settle", "agent_settled"].map(stage => ({ ghost, key, stage }))));

test.each(acceptanceCases)("acknowledged full-text insertion is draft-only at $stage (ghost=$ghost, key=$key)", async ({ ghost, key, stage }) => {
  const s = await setup({ ghost });
  const text = `${PROMPT} one  two '日本語'`;
  const accepted = vi.fn();
  s.h.pi.events.on("interactive-shell:suggestion-accepted", accepted);
  const insert = vi.fn(function (this: unknown) {
    expect(this).toBe(s.ctx.ui.editor);
    expect(s.ctx.ui.editorText).toBe(text);
  });
  s.ctx.ui.editor[Symbol.for("pi-plugins.editor-insert.v1")] = insert;
  await s.h.emit("agent_start", {}, s.ctx);
  expectDisplayed(await s.offer(text), text, ghost);
  if (stage !== "acknowledged") await s.h.emit("agent_end", {}, s.ctx);
  if (["agent_before_settle", "agent_settled"].includes(stage)) await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
  if (stage === "agent_settled") await s.h.emit("agent_settled", {}, s.ctx);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(insert).not.toHaveBeenCalled();
  expect(s.diagnostics().ready).toBe(true);
  expect(s.ctx.ui.press(key)).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([text]);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(accepted).not.toHaveBeenCalled();
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.press(key)).toBe(false);
  expect(s.ctx.ui.editorWrites).toEqual([text]);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(s.diagnostics().ready).toBe(false);
  expectNoSubmission(s);
});

test.each([false, true])("busy stash takes only acknowledged text, once, without editing or submitting (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  const text = `${PROMPT} one  two '日本語'`;
  const insert = vi.fn();
  const accepted = vi.fn();
  s.ctx.ui.editor[Symbol.for("pi-plugins.editor-insert.v1")] = insert;
  s.h.pi.events.on("interactive-shell:suggestion-accepted", accepted);
  await s.h.emit("agent_start", {}, s.ctx);
  const pending = s.execute(text);
  const take = () => {
    const request: { text?: string } = {};
    s.h.pi.events.emit("prompt:take-next", request);
    return request;
  };
  expect(take()).toEqual({});
  expect(s.ctx.ui.press(TAB)).toBe(false);
  s.render();
  // Output alone is not acknowledgement until its queued ownership recheck succeeds.
  expect(take()).toEqual({});
  expect(s.ctx.ui.press(RIGHT)).toBe(false);
  expectDisplayed(await pending, text, ghost);
  const alreadyTaken = { text: "existing stash" };
  s.h.pi.events.emit("prompt:take-next", alreadyTaken);
  expect(alreadyTaken.text).toBe("existing stash");
  expect(take()).toEqual({ text });
  expect(take()).toEqual({});
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.ctx.ui.editorText).toBe("");
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(insert).not.toHaveBeenCalled();
  expect(accepted).not.toHaveBeenCalled();
  expect(s.diagnostics().ready).toBe(false);
  expectNoSubmission(s);
});

const consumptionCases = [false, true].flatMap(ghost => ["prompt", "terminal"].flatMap(kind =>
  ["accept", "stash"].map(consume => ({ ghost, kind, consume }))));

test.each(consumptionCases)("early $kind $consume suppresses final-tag resurrection until a new run (ghost=$ghost)", async ({ ghost, kind, consume }) => {
  // This classifier would approve a conflicting candidate if settlement wrongly vetted it.
  const s = await setup({ ghost, jevProbability: 0.9 });
  s.h.pi.events.on("interactive-shell:inspect", ({ reply }: any) => reply({ available: true, layout: "inline" }));
  await s.h.emit("agent_start", {}, s.ctx);
  const text = kind === "prompt" ? PROMPT : "!i printf 'one  two'";
  const pending = kind === "prompt" ? s.execute(text) : s.terminal(text.slice(3));
  s.render();
  expect((await pending).details.status).toBe("displayed");
  if (consume === "accept") {
    expect(s.ctx.ui.press(TAB)).toBe(true);
    expect(s.ctx.ui.editorText).toBe(text);
    expect(s.ctx.ui.editorWrites).toEqual([text]);
    // Even deleting or stashing an accepted draft cannot revive a later automatic tag.
    s.ctx.ui.editorText = "";
  } else {
    const request: { text?: string } = {};
    s.h.pi.events.emit("prompt:take-next", request);
    expect(request.text).toBe(text);
    expect(s.ctx.ui.editorWrites).toEqual([]);
  }
  const writes = [...s.ctx.ui.editorWrites];
  const result: any = await s.h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Done.\n<next>Conflicting automatic suggestion</next>" }] } }, s.ctx);
  expect(result.message.content[0].text).toBe("Done.");
  await s.settle();
  expect(s.jev.calls).toEqual([]);
  expect(s.diagnostics().vet).toBe("not run");
  expect(s.diagnostics().offer).toBe("none");
  s.render();
  expect(s.ctx.ui.press(TAB)).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(s.ctx.ui.editorText).toBe("");
  expect(s.ctx.ui.editorWrites).toEqual(writes);
  expect(s.ctx.ui.widgets.size).toBe(0);
  expectNoSubmission(s);

  await s.h.emit("agent_start", {}, s.ctx);
  await s.h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Ready.\n<next>Fresh automatic suggestion</next>" }] } }, s.ctx);
  await s.settle();
  expect(s.jev.calls).toHaveLength(1);
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe("Fresh automatic suggestion");
  expectNoSubmission(s);
});

test.each([false, true].flatMap(ghost => ["completed", "failed", "aborted", "error"].map(outcome => ({ ghost, outcome }))))("$outcome settlement preserves a busy-accepted draft without further writes (ghost=$ghost)", async ({ ghost, outcome }) => {
  const s = await setup({ ghost });
  const insert = vi.fn();
  s.ctx.ui.editor[Symbol.for("pi-plugins.editor-insert.v1")] = insert;
  await s.h.emit("agent_start", {}, s.ctx);
  await s.offer();
  expect(s.ctx.ui.press(RIGHT)).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([PROMPT]);
  await s.h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Done.\n<next>Conflicting automatic suggestion</next>" }] } }, s.ctx);
  await s.h.emit("agent_end", {}, s.ctx);
  await s.settle(outcome);
  s.render();
  expect(s.ctx.ui.press(TAB)).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(s.ctx.ui.editorText).toBe(PROMPT);
  expect(s.ctx.ui.editorWrites).toEqual([PROMPT]);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(s.jev.calls).toEqual([]);
  expectNoSubmission(s);
});

test.each(["failed", "aborted", "error", undefined])("unsuccessful or unobserved settlement invalidates acknowledged prompt (%s)", async outcome => {
  const s = await setup();
  await s.h.emit("agent_start", {}, s.ctx);
  await s.offer();
  if (outcome !== undefined) await s.h.emit("agent_before_settle", { outcome }, s.ctx);
  await s.h.emit("agent_settled", {}, s.ctx);
  expect(s.ctx.ui.widgets.size).toBe(0);
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(s.jev.calls).toEqual([]);
});

test.each(["Final without tag", "Done\n<next>Conflicting automatic suggestion</next>"])("explicit offer survives final answer and bypasses Jev: %j", async text => {
  const s = await setup();
  await s.h.emit("agent_start", {}, s.ctx);
  await s.offer();
  const result: any = await s.h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text }] } }, s.ctx);
  if (text.includes("<next>")) expect(result.message.content[0].text).toBe("Done");
  await s.settle();
  expect(s.jev.calls).toEqual([]);
  expect(s.ctx.ui.widgetLines("next-prompt")).toEqual([`→ ${PROMPT}  Tab to accept`]);
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorText).toBe(PROMPT);
  expectNoSubmission(s);
});

test("post-acknowledgement focus loss before settlement still withdraws the offer", async () => {
  const s = await setup();
  await s.offer();
  s.ctx.ui.focus({});
  expect(s.ctx.ui.press(TAB)).toBe(false);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  s.ctx.ui.focus(s.ctx.ui.editor);
  expect(s.ctx.ui.press(TAB)).toBe(false);
});

test.each([false, true])("typing conceals the same acknowledged prompt across repeated clear/restore cycles (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  await s.h.emit("agent_start", {}, s.ctx);
  await s.offer();
  const owner = s.diagnostics().state.offerId;
  for (const draft of ["x", "restored  draft 日本語", "swapped draft"]) {
    s.ctx.ui.edit(draft);
    // Live text suppresses output and acceptance before deferred reconciliation.
    expect(s.render()?.join("") ?? "").not.toContain("marimo");
    expect(s.ctx.ui.press(TAB)).toBe(false);
    const take: { text?: string } = {};
    s.h.pi.events.emit("prompt:take-next", take);
    expect(take).toEqual({});
    await vi.advanceTimersByTimeAsync(0);
    expect(s.ctx.ui.widgets.size).toBe(0);
    expect(s.diagnostics().state.offerId).toBe(owner);
    expect(s.ctx.ui.editorText).toBe(draft);
    s.ctx.ui.edit("");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.render()?.join("").replace(/\x1b\[[0-9;]*m/g, "")).toContain(PROMPT);
    expect(s.diagnostics().state.offerId).toBe(owner);
  }
  expect(s.diagnostics().trace.filter((event: any) => event.event === "acknowledge")).toHaveLength(1);
  expect(s.diagnostics().state.busy).toBe(true);
  expect(s.ctx.ui.press(RIGHT)).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([PROMPT]);
  expectNoSubmission(s);
});


// Completed explicit offers keep their installed surface across temporary Sidebar focus.
test.each([false, true])("completed offer suspends and resumes only on focused render (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  const baseRender = s.ctx.ui.editor.render;
  await s.h.emit("agent_start", {}, s.ctx);
  const text = PROMPT;
  expect((await s.offer(text)).details.status).toBe("displayed");
  await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
  await s.h.emit("agent_settled", {}, s.ctx);
  s.render();
  const installedRender = s.ctx.ui.editor.render;
  const installedWidget = s.ctx.ui.widgets.get("next-prompt");
  const accepted = vi.fn();
  const insert = vi.fn();
  s.h.pi.events.on("interactive-shell:suggestion-accepted", accepted);
  s.ctx.ui.editor[Symbol.for("pi-plugins.editor-insert.v1")] = insert;
  let sidebarDraft = "";
  s.ctx.ui.focus({
    [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded",
    getText: () => sidebarDraft,
  });
  // Even before the first unfocused repaint, neither acceptance nor stash may take it.
  const sidebarTake: { text?: string } = {};
  s.h.pi.events.emit("prompt:take-next", sidebarTake);
  expect(sidebarTake.text).toBeUndefined();
  expect(s.ctx.ui.press("\t")).toBe(false);
  sidebarDraft = "PRIVATE_SIDEBAR_DRAFT";
  expect(s.ctx.ui.press("x")).toBe(false);
  for (let i = 0; i < 3; i++) {
    expect(s.render()).toEqual(ghost ? baseRender(80) : []);
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(s.ctx.ui.editorText).toBe("");
  expect(s.ctx.ui.editor.render).toBe(installedRender);
  expect(s.ctx.ui.widgets.get("next-prompt")).toBe(installedWidget);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  expect(insert).not.toHaveBeenCalled();
  const suspended = await lifecycle(s);
  expect(suspended.state).toMatchObject({ suspended: true, editorEmpty: true });
  expect(suspended.after).toMatchObject({ visible: false, suspended: true });
  expect(suspended.trace.filter((event: any) => event.event === "suspend")).toHaveLength(1);
  s.ctx.ui.focus(s.ctx.ui.editor);
  const returnedTake: { text?: string } = {};
  s.h.pi.events.emit("prompt:take-next", returnedTake);
  expect(returnedTake.text).toBeUndefined();
  expect(s.ctx.ui.press("\t")).toBe(false); // Focus alone is not a shown frame.
  const returnedAccept = { handled: false };
  s.h.pi.events.emit("prompt:accept-next", returnedAccept);
  expect(returnedAccept.handled).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(s.ctx.ui.editorWrites).toEqual([]);
  // No revival keystroke: the retained normal render surface restores the offer.
  expect(s.render()?.join("\n").replace(/\x1b\[[0-9;]*m/g, "")).toContain(text);
  for (let i = 0; i < 5; i++) expect(s.render()?.join("\n").replace(/\x1b\[[0-9;]*m/g, "")).toContain(text);
  const info = await lifecycle(s);
  expect(info.state.suspended).toBe(false);
  expect(info.after).toMatchObject({ visible: true, suspended: false, busy: false, settled: true });
  expect(info.trace.filter((event: any) => event.event === "suspend")).toHaveLength(1);
  expect(info.trace.filter((event: any) => event.event === "resume")).toHaveLength(1);
  expect(info.trace.filter((event: any) => event.event === "acknowledge")).toHaveLength(1);
  expect(JSON.stringify(info)).not.toContain("PRIVATE_SIDEBAR_DRAFT");
  expect(s.ctx.ui.editor.render).toBe(installedRender);
  expect(s.ctx.ui.widgets.get("next-prompt")).toBe(installedWidget);
  expect(s.ctx.ui.press("\t")).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([text]);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(accepted.mock.calls).toEqual([]);
  expect(s.ctx.ui.press("\t")).toBe(false);
  expect(s.ctx.ui.editorWrites).toEqual([text]);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(s.h.messages).toEqual([]);
});

test.each([false, true])("main draft conceals a suspended offer until cleared with main focus (ghost=%s)", async ghost => {
  for (const trigger of ["render", "input"]) {
    const s = await setup({ ghost });
    const baseRender = s.ctx.ui.editor.render;
    await s.h.emit("agent_start", {}, s.ctx);
    await s.offer();
    await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
    await s.h.emit("agent_settled", {}, s.ctx);
    s.ctx.ui.focus({ [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" });
    s.render();
    s.ctx.ui.editorText = "PRIVATE_MAIN_DRAFT";
    if (trigger === "render") s.render();
    else s.ctx.ui.press("x");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.ctx.ui.editorText).toBe("PRIVATE_MAIN_DRAFT");
    expect(s.ctx.ui.editor.render).toBe(baseRender);
    expect(s.ctx.ui.widgets.size).toBe(0);
    s.ctx.ui.edit("");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.ctx.ui.widgets.size).toBe(0); // Empty but still outside main focus.
    s.ctx.ui.focus(s.ctx.ui.editor);
    s.ctx.ui.press("\x1b[A"); // Compatibility reconciliation after focus returns.
    await vi.advanceTimersByTimeAsync(0);
    s.render();
    expect(s.ctx.ui.editorWrites).toEqual([]);
    expect(s.diagnostics().trace.filter((event: any) => event.event === "acknowledge")).toHaveLength(1);
    expect(s.ctx.ui.press("\t")).toBe(true);
    expect(s.ctx.ui.editorWrites).toEqual([PROMPT]);
  }
});

test.each([false, true])("focus loss remains strict before acknowledgement or while busy (ghost=%s)", async ghost => {
  for (const stage of ["pending", "acknowledged", "before-settle"]) {
    const s = await setup({ ghost });
    const baseRender = s.ctx.ui.editor.render;
    await s.h.emit("agent_start", {}, s.ctx);
    const pending = stage === "pending" ? s.execute() : undefined;
    if (stage !== "pending") await s.offer();
    if (stage === "before-settle") await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
    s.ctx.ui.focus({ [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" });
    s.render();
    await vi.advanceTimersByTimeAsync(0);
    if (pending) expect((await pending).details.status).toBe("blocked");
    expect(s.ctx.ui.editor.render).toBe(baseRender);
    expect(s.ctx.ui.widgets.size).toBe(0);
    s.ctx.ui.focus(s.ctx.ui.editor);
    await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
    await s.h.emit("agent_settled", {}, s.ctx);
    s.render();
    expect(s.ctx.ui.press("\t")).toBe(false);
    expect(s.ctx.ui.editorWrites).toEqual([]);
  }
});

test.each([false, true])("failed settlement never preserves an unfocused acknowledged offer (ghost=%s)", async ghost => {
  for (const outcome of ["failed", "aborted"]) {
    const s = await setup({ ghost });
    const baseRender = s.ctx.ui.editor.render;
    await s.h.emit("agent_start", {}, s.ctx);
    await s.offer();
    s.ctx.ui.focus({ [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" });
    await s.h.emit("agent_before_settle", { outcome }, s.ctx);
    await s.h.emit("agent_settled", {}, s.ctx);
    expect(s.ctx.ui.editor.render).toBe(baseRender);
    expect(s.ctx.ui.widgets.size).toBe(0);
    s.ctx.ui.focus(s.ctx.ui.editor);
    s.render();
    expect(s.ctx.ui.press("\t")).toBe(false);
    expect(s.ctx.ui.editorWrites).toEqual([]);
  }
});

test.each([false, true])("reset and new turn dispose a suspended surface permanently (ghost=%s)", async ghost => {
  for (const event of ["agent_start", "input", "user_bash", "prompt:clear", "session_tree", "model_select", "session_compact", "session_start", "session_shutdown", "off"]) {
    const s = await setup({ ghost });
    const baseRender = s.ctx.ui.editor.render;
    await s.h.emit("agent_start", {}, s.ctx);
    await s.offer();
    await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
    await s.h.emit("agent_settled", {}, s.ctx);
    s.ctx.ui.focus({ [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" });
    s.render();
    if (event === "prompt:clear") s.h.pi.events.emit(event, {});
    else if (event === "off") await s.h.commands.get("next-prompt").handler("off", s.ctx);
    else await s.h.emit(event, {}, s.ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.ctx.ui.editor.render, event).toBe(baseRender);
    expect(s.ctx.ui.widgets.size, event).toBe(0);
    s.ctx.ui.focus(s.ctx.ui.editor);
    s.render();
    expect(s.ctx.ui.press("\t"), event).toBe(false);
    const take: { text?: string } = {};
    s.h.pi.events.emit("prompt:take-next", take);
    expect(take.text, event).toBeUndefined();
    expect(s.ctx.ui.editorWrites, event).toEqual([]);
  }
});

test.each([false, true])("queued invalidation rechecks returned focus instead of clearing the current offer (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  await s.h.emit("agent_start", {}, s.ctx);
  const pending = s.execute();
  s.ctx.ui.focus({ [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" });
  s.render(); // Queue a strict pre-ack invalidation, but focus returns in this stack.
  s.ctx.ui.focus(s.ctx.ui.editor);
  await Promise.resolve();
  expect(s.render()?.length).toBeGreaterThan(0);
  expect((await pending).details.status).toBe("displayed");
  await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
  await s.h.emit("agent_settled", {}, s.ctx);
  s.render();
  expect(s.ctx.ui.press("\t")).toBe(true);
  expect(s.ctx.ui.editorWrites).toHaveLength(1);
});

test.each([false, true])("stale clear reconciliation cannot suppress a replacement queued owner's reveal (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  s.ctx.ui.edit("first draft");
  expectQueued(await s.execute());
  s.ctx.ui.edit("");
  s.h.pi.events.emit("prompt:clear", {});
  s.ctx.ui.edit("replacement draft");
  const replacementText = "/replacement one  two";
  expectQueued(await s.execute(replacementText), replacementText);
  s.ctx.ui.edit("");
  await vi.advanceTimersByTimeAsync(0);
  expect(s.render()?.join("").replace(/\x1b\[[0-9;]*m/g, "")).toContain(replacementText);
  await Promise.resolve();
  expect(s.ctx.ui.press(TAB)).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([replacementText]);
});

test.each([false, true])("stale render invalidation cannot erase a replacement offer (ghost=%s)", async ghost => {
  const s = await setup({ ghost });
  const pending = s.execute();
  s.ctx.ui.focus({ [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" });
  s.render(); // Old owner's invalidation has not run yet.
  s.h.pi.events.emit("prompt:clear", {});
  s.ctx.ui.focus(s.ctx.ui.editor);
  const replacementText = "/replacement one  two";
  const replacement = s.execute(replacementText);
  s.render();
  expect((await pending).details.status).toBe("blocked");
  expect((await replacement).details.status).toBe("displayed");
  await vi.advanceTimersByTimeAsync(0);
  expect(s.ctx.ui.press("\t")).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([replacementText]);
});


test("focused ghost without a cursor remains suspended until output includes the offer", async () => {
  const s = await setup({ ghost: true });
  let cursor = true;
  s.ctx.ui.editor.render = () => cursor ? ["\x1b[7m \x1b[0m"] : ["plain editor without cursor"];
  await s.h.emit("agent_start", {}, s.ctx);
  await s.offer();
  await s.h.emit("agent_before_settle", { outcome: "completed" }, s.ctx);
  await s.h.emit("agent_settled", {}, s.ctx);
  s.ctx.ui.focus({ [Symbol.for("pi-plugins.editor-surface.v1")]: "embedded" });
  s.render();
  const installed = s.ctx.ui.editor.render;
  cursor = false;
  s.ctx.ui.focus(s.ctx.ui.editor);
  for (let i = 0; i < 3; i++) expect(s.render()).toEqual(["plain editor without cursor"]);
  const info = await lifecycle(s);
  expect(info.state.suspended).toBe(true);
  expect(info.after).toMatchObject({ visible: false, suspended: true });
  expect(info.trace.filter((event: any) => event.event === "resume")).toHaveLength(0);
  expect(s.ctx.ui.press("\t")).toBe(false);
  const take: { text?: string } = {};
  s.h.pi.events.emit("prompt:take-next", take);
  expect(take.text).toBeUndefined();
  expect(s.ctx.ui.editorWrites).toEqual([]);
  cursor = true;
  expect(s.render()?.join("\n").replace(/\x1b\[[0-9;]*m/g, "")).toContain(PROMPT);
  expect(s.ctx.ui.editor.render).toBe(installed);
  const resumed = await lifecycle(s);
  expect(resumed.state.suspended).toBe(false);
  expect(resumed.trace.filter((event: any) => event.event === "resume")).toHaveLength(1);
  expect(resumed.trace.filter((event: any) => event.event === "acknowledge")).toHaveLength(1);
  expect(s.ctx.ui.press("\t")).toBe(true);
  expect(s.ctx.ui.editorWrites).toEqual([PROMPT]);
  expect(s.ctx.ui.press("\t")).toBe(false);
});

test("offer tools are marked read-only, so tool-gate's chat and plan workflows allow them", async () => {
  const s = await setup();
  for (const name of ["offer_prompt", "offer_terminal"]) expect(s.h.tools.get(name).annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
});
