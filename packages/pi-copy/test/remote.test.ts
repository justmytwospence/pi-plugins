import { expect, test, vi } from "vitest";
import piCopy from "../src/index.ts";
import { assistantEntry, harness, userEntry } from "./harness.ts";

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

/** /yank or /copy-mode in a terminal hosted by PiFi: one open view and a scripted client. */
function setup(answers: Array<(dialog: any) => unknown>, command = "yank", branch: unknown[] = [userEntry("Run `npm test` in packages/app")]) {
  const h = harness();
  const dialogs: any[] = [];
  const signals: AbortSignal[] = [];
  h.pi.events.on("pifi.remote-ui.v1", (request: any) => {
    request.ui = {
      present: async (dialog: any, { signal }: { signal: AbortSignal }) => {
        dialogs.push(dialog);
        signals.push(signal);
        const next = answers.shift();
        return next ? next(dialog) : new Promise(() => {});
      },
    };
  });
  piCopy(h.pi);
  const ctx = h.ctx({ mode: "tui", sessionManager: { getBranch: () => branch } });
  let draft = "keep";
  ctx.ui.getEditorText = () => draft;
  ctx.ui.setEditorText = (text: string) => { draft = text; };
  let picker: any;
  ctx.ui.custom = (factory: any) =>
    new Promise((resolve) => {
      picker = factory({ requestRender() {} }, theme, undefined, (r: unknown) => { closes++; resolve(r); });
    });
  let closes = 0;
  return { h, ctx, dialogs, signals, closes: () => closes, run: () => h.commands.get(command).handler("", ctx), draft: () => draft, picker: () => picker };
}

test("a client picks a piece, sees it whole and adds it after the draft", async () => {
  const s = setup([
    () => ({ kind: "form", values: { query: "npm", list: "all" } }),
    () => ({ kind: "form", values: { piece: "0" } }),
    () => ({ kind: "action", actionId: "insert" }),
  ]);
  await s.run();
  const [, results, shown] = s.dialogs;
  const first = results.presentation.fields[0].options[0];
  expect(shown.presentation.children[0]).toMatchObject({ t: "code", text: first.preview });
  expect(s.draft()).toBe(`keep ${first.preview}`);
});

test("a client that is done leaves the draft and closes the picker", async () => {
  const s = setup([() => ({ kind: "cancel" })]);
  await s.run();
  expect(s.draft()).toBe("keep");
});

const branch = [
  userEntry("first question"),
  assistantEntry("Intro line\n\nThe Answer is 42\nlast line"),
  { type: "message", message: { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "exit 1: answer missing" }] } },
];
const options = (dialog: any) => dialog.presentation.fields[0].options;

test("/copy-mode: a client searches the transcript with copy mode's patterns and adds a whole piece", async () => {
  const s = setup([
    () => ({ kind: "form", values: { query: "ans.er", list: "all" } }),
    () => ({ kind: "form", values: { piece: "1" } }),
    () => ({ kind: "action", actionId: "again" }),
    () => ({ kind: "form", values: { query: "Answer", list: "all" } }),
    () => ({ kind: "form", values: { piece: "0" } }),
    () => ({ kind: "action", actionId: "insert" }),
  ], "copy-mode", branch);
  await s.run();
  const [query, results, shown, , sensitive] = s.dialogs;
  expect(query.presentation).toMatchObject({ formId: "copy-mode-query" });
  expect(options(results).map((o: any) => o.label)).toEqual(["tool (error) · exit 1: answer missing", "reply · The Answer is 42 last line"]);
  expect(options(results)[1].preview).toBe("The Answer is 42\nlast line");
  const whole = "Intro line\n\nThe Answer is 42\nlast line";
  expect(shown.presentation.children[0]).toEqual({ t: "code", text: whole });
  expect(options(sensitive)).toHaveLength(1);
  expect(s.draft()).toBe(`keep ${whole}`);
  expect(s.closes()).toBe(1);
});

test.each([["user", ["you · > first question"]], ["error", ["tool (error) · [bash] exit 1: answer missing"]], ["fabricated", 3]])("/copy-mode lists %s", async (list, want) => {
  const s = setup([() => ({ kind: "form", values: { query: "", list } }), () => ({ kind: "cancel" })], "copy-mode", branch);
  await s.run();
  const labels = options(s.dialogs[1]).map((o: any) => o.label);
  if (typeof want === "number") expect(labels).toHaveLength(want);
  else expect(labels).toEqual(want);
  expect(s.draft()).toBe("keep");
});

test("/copy-mode sends no earlier search, and closing the terminal view retires the client's answer", async () => {
  let answer!: (value: unknown) => void;
  const s = setup([() => new Promise((resolve) => { answer = resolve; })], "copy-mode", branch);
  const pending = s.run();
  await vi.waitFor(() => expect(s.dialogs).toHaveLength(1));
  for (const key of ["/", ..."SECRET", "\r"]) s.picker().handleInput(key);
  s.picker().handleInput("q");
  await pending;
  expect(s.signals[0]?.aborted).toBe(true);
  answer({ kind: "form", values: { query: "answer", list: "all" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(s.draft()).toBe("keep");
  expect(s.closes()).toBe(1);
  const again = setup([() => ({ kind: "cancel" })], "copy-mode", branch);
  await again.run();
  expect(JSON.stringify([s.dialogs, again.dialogs])).not.toContain("SECRET");
});

test("the copy-mode shortcut and event stay in the terminal", async () => {
  const s = setup([]);
  await s.h.emit("session_start", {}, s.ctx);
  const byKey = s.h.shortcuts.get("alt+s").handler(s.ctx);
  s.picker().handleInput("q");
  await byKey;
  const request = { direction: "forward", handled: false };
  s.h.pi.events.emit("copy-mode:open", request);
  expect(request.handled).toBe(true);
  expect(s.dialogs).toEqual([]);
});

test("a piece too long to show says so and is added whole", async () => {
  const long = "x".repeat(90_000);
  const s = setup([
    () => ({ kind: "form", values: { query: "", list: "all" } }),
    () => ({ kind: "form", values: { piece: "0" } }),
    () => ({ kind: "action", actionId: "insert" }),
  ], "yank", [userEntry(long)]);
  await s.run();
  expect(s.dialogs[2].presentation.children[1].text).toContain("first 80000 of 90000");
  expect(s.draft()).toBe(`keep ${long}`);
});

test("closing the terminal picker retires the remote dialog", async () => {
  const s = setup([]);
  const pending = s.run();
  await vi.waitFor(() => expect(s.picker()).toBeDefined());
  s.picker().handleInput("\x1b");
  await pending;
  expect(s.signals[0]?.aborted).toBe(true);
  expect(s.draft()).toBe("keep");
});
