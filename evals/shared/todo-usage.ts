import { branchOf, type Session, type SessionEntry } from "./sessions.ts";

export interface Usage {
  sessions: number;
  sessionsUsingTodo: number;
  toolResults: number;
  todoResults: number;
  todoResultsByAction: Record<string, number>;
  assistantMessagesWithToolCalls: number;
  assistantMessagesWithOnlyTodoCalls: number;
  storedTextCharacters: number;
  projectedTextCharacters: number;
  receiptCharacters: number;
  checklistCharacters: number;
  consecutiveCreateRuns: number;
  adjacentCompleteStartPairs: number;
  sessionsWithCompaction: number;
  sessionsWithSubagents: number;
  sessionsWithBackgroundTasks: number;
  sessionsWithPlan: number;
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const message = (entry: SessionEntry) => entry.type === "message" ? record(entry.message) : {};
const actions = new Set(["create", "update", "list", "get", "delete", "clear", "apply"]);
const mutations = new Set(["create", "update", "delete", "clear", "apply"]);
const detailsOf = (entry: SessionEntry) => record(message(entry).details);
const isTodoStatus = (entry: SessionEntry, status: string) => message(entry).toolName === "todo" && detailsOf(entry).action === "update" && record(detailsOf(entry).params).status === status;

function projectedLength(msg: Record<string, unknown>, text: string): number {
  const details = record(msg.details);
  const receipt = record(details.receipt);
  if (msg.isError === true || details.error || typeof details.action !== "string" || !mutations.has(details.action) || receipt.version !== 2 || typeof receipt.text !== "string" || receipt.text.includes("\n") || !Array.isArray(msg.content) || msg.content.length !== 1) return text.length;
  const part = record(msg.content[0]);
  return part.type === "text" && typeof part.text === "string" && part.text.startsWith(`${receipt.text}\n\nTodo list (`) ? receipt.text.length : text.length;
}
const textOf = (value: unknown): string => typeof value === "string" ? value : Array.isArray(value) ? value.map((part) => typeof part === "string" ? part : String(record(part).text ?? "")).join("") : "";

export function todoUsage(sessions: readonly Session[]): Usage {
  const usage: Usage = { sessions: 0, sessionsUsingTodo: 0, toolResults: 0, todoResults: 0, todoResultsByAction: {}, assistantMessagesWithToolCalls: 0, assistantMessagesWithOnlyTodoCalls: 0, storedTextCharacters: 0, projectedTextCharacters: 0, receiptCharacters: 0, checklistCharacters: 0, consecutiveCreateRuns: 0, adjacentCompleteStartPairs: 0, sessionsWithCompaction: 0, sessionsWithSubagents: 0, sessionsWithBackgroundTasks: 0, sessionsWithPlan: 0 };
  usage.sessions = sessions.length;
  for (const session of sessions) {
    const branch = branchOf(session.entries);
    const results = branch.filter((e) => message(e).role === "toolResult");
    const todo = results.filter((e) => message(e).toolName === "todo");
    usage.toolResults += results.length;
    usage.todoResults += todo.length;
    if (todo.length) usage.sessionsUsingTodo++;
    for (const result of todo) {
      const msg = message(result);
      const action = record(msg.details).action;
      const key = typeof action === "string" && actions.has(action) ? action : "unknown";
      usage.todoResultsByAction[key] = (usage.todoResultsByAction[key] ?? 0) + 1;
      const text = textOf(msg.content);
      const checklist = text.indexOf("Todo list (");
      usage.storedTextCharacters += text.length;
      usage.projectedTextCharacters += projectedLength(msg, text);
      usage.receiptCharacters += checklist < 0 ? text.length : checklist;
      usage.checklistCharacters += checklist < 0 ? 0 : text.length - checklist;
    }
    const calls = branch.filter((e) => message(e).role === "assistant");
    for (const entry of calls) {
      const toolCalls = Array.isArray(message(entry).content) ? (message(entry).content as unknown[]).filter((x) => record(x).type === "toolCall") : [];
      if (!toolCalls.length) continue;
      usage.assistantMessagesWithToolCalls++;
      if (toolCalls.every((x) => record(x).name === "todo")) usage.assistantMessagesWithOnlyTodoCalls++;
    }
    const isCreate = (entry: SessionEntry) => message(entry).toolName === "todo" && detailsOf(entry).action === "create";
    for (let i = 1; i < results.length; i++) {
      if (isCreate(results[i - 1]!) && isCreate(results[i]!) && (i === 1 || !isCreate(results[i - 2]!))) usage.consecutiveCreateRuns++;
      if (isTodoStatus(results[i - 1]!, "completed") && isTodoStatus(results[i]!, "in_progress")) usage.adjacentCompleteStartPairs++;
    }
    const hasTool = (names: readonly string[]) => branch.some((entry) => {
      const msg = message(entry);
      return (msg.role === "toolResult" && names.includes(String(msg.toolName))) ||
        (msg.role === "assistant" && Array.isArray(msg.content) && msg.content.some((part) => record(part).type === "toolCall" && names.includes(String(record(part).name))));
    });
    if (branch.some((e) => e.type === "compaction")) usage.sessionsWithCompaction++;
    if (hasTool(["subagent"])) usage.sessionsWithSubagents++;
    if (hasTool(["bg_run", "bg_wait", "bg_logs", "bg_kill"])) usage.sessionsWithBackgroundTasks++;
    if (hasTool(["plan_mode_question", "plan_mode_complete", "plan_ask_planner", "ask_planner", "planner_answer"]) || branch.some((e) => e.type === "custom" && ["plan-run", "plan-mode:pair", "plan-mode:inline"].includes(String(e.customType)))) usage.sessionsWithPlan++;
  }
  return usage;
}
