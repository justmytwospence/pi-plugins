import assert from "node:assert/strict";
import { test } from "node:test";
import { todoUsage } from "./todo-usage.ts";
import type { SessionEntry } from "./sessions.ts";

const msg = (role: string, content: unknown, extra: Record<string, unknown> = {}): SessionEntry => ({ type: "message", message: { role, content, ...extra } });
const session = (...entries: SessionEntry[]) => ({ file: "private-path", cwd: "/work", entries });
const result = (action: string, text: string, params = {}, extra = {}) => msg("toolResult", [{ type: "text", text }], { toolName: "todo", details: { action, params, ...extra } });

test("counts current branch results, intact projections, streaks and adjacent transitions", () => {
  const checklist = "Todo list (0/1 done):\n    - [ ] private";
  const text = `Created\n\n${checklist}`;
  const branch = [
    msg("assistant", [{ type: "toolCall", name: "todo", arguments: { action: "create" } }]),
    result("create", text, {}, { receipt: { version: 2, text: "Created" } }),
    result("create", text, {}, { receipt: { version: 2, text: "Wrong" } }),
    result("create", "Third"),
    result("update", "Done", { status: "completed" }),
    msg("toolResult", "Other", { toolName: "bash" }),
    result("update", "Started", { status: "in_progress" }),
    result("update", "Done", { status: "completed" }),
    result("update", "Started", { status: "in_progress" }),
    result("private action", "Other"),
  ];
  const old = result("create", "ignored");
  old.id = "old"; old.parentId = null;
  for (const [i, entry] of branch.entries()) { entry.id = `b${i}`; entry.parentId = i ? `b${i - 1}` : null; }
  const stored = text.length * 2 + "ThirdDoneOtherStartedDoneStartedOther".length - "Other".length;
  assert.deepEqual(todoUsage([session(old, ...branch)]), {
    sessions: 1, sessionsUsingTodo: 1, toolResults: 9, todoResults: 8,
    todoResultsByAction: { create: 3, update: 4, unknown: 1 },
    assistantMessagesWithToolCalls: 1, assistantMessagesWithOnlyTodoCalls: 1,
    storedTextCharacters: stored, projectedTextCharacters: stored - (text.length - "Created".length),
    receiptCharacters: stored - checklist.length * 2, checklistCharacters: checklist.length * 2,
    consecutiveCreateRuns: 1, adjacentCompleteStartPairs: 1,
    sessionsWithCompaction: 0, sessionsWithSubagents: 0, sessionsWithBackgroundTasks: 0, sessionsWithPlan: 0,
  });
});

test("only intact v2 mutation receipts are projected", () => {
  const text = "Receipt\n\nTodo list (0/1 done):\n    - [ ] task";
  const details = { receipt: { version: 2, text: "Receipt" } };
  const entries = [result("create", text, {}, details), result("list", text, {}, details), result("create", text, {}, { receipt: { version: 1, text: "Receipt" } }), result("create", text, {}, { ...details, error: "failed" }), msg("toolResult", [{ type: "text", text }], { toolName: "todo", isError: true, details: { action: "create", ...details } }), msg("toolResult", [{ type: "text", text }, { type: "text", text: "extra" }], { toolName: "todo", details: { action: "create", ...details } })];
  const usage = todoUsage([session(...entries)]);
  assert.equal(usage.projectedTextCharacters, usage.storedTextCharacters - text.length + "Receipt".length);
});

test("integration detection uses exact tools and entry types, not text", () => {
  const noise = session(msg("user", "subagent bg_run plan compaction"), { type: "not-compaction", customType: "plan-run" }, msg("toolResult", "plan", { toolName: "subagent-extra" }));
  const positive = session({ type: "compaction" }, { type: "custom", customType: "plan-run" }, msg("assistant", [{ type: "toolCall", name: "subagent" }, { type: "toolCall", name: "bg_run" }]));
  const usage = todoUsage([noise, positive]);
  assert.equal(usage.sessionsWithCompaction, 1);
  assert.equal(usage.sessionsWithSubagents, 1);
  assert.equal(usage.sessionsWithBackgroundTasks, 1);
  assert.equal(usage.sessionsWithPlan, 1);
});

test("empty input returns zero aggregates without exposing session metadata", () => {
  assert.equal(todoUsage([]).sessions, 0);
  assert.deepEqual(todoUsage([session()]).todoResultsByAction, {});
});
