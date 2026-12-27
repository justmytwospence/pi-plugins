/**
 * Prompt search as typed dialogs for PiFi clients: a query, a result picker and the full
 * text. Only the prompts the terminal picker was given (this session's branch) are shown.
 */
import { matchPrompts } from "./picker.ts";
import type { Present } from "./pifi-present.ts";

const RESULTS = 50;
const PREVIEW = 2_000;
/** Display bound only: an inserted prompt is always the whole original. */
const SHOWN = 100_000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Resolves to the prompt to add to the draft, or undefined when the client gave up. */
export async function searchRemotely(present: Present, prompts: readonly string[], signal: AbortSignal): Promise<string | undefined> {
  const base = { version: 1, kind: "question" } as const;
  let label = "Search prompts";
  while (!signal.aborted) {
    const asked = await present({
      ...base, title: "Prompt history", display: "dock",
      presentation: { t: "form", formId: "history-query", submitLabel: "Search",
        fields: [{ kind: "text", name: "query", label, placeholder: "Blank lists the most recent" }] },
    }, { signal });
    if (asked.kind !== "form") return;
    const query = typeof asked.values.query === "string" ? asked.values.query.trim() : "";
    const matches = matchPrompts(prompts, query).slice(0, RESULTS);
    if (!matches.length) {
      label = "No matching prompts. Search again";
      continue;
    }
    const picked = await present({
      ...base, title: "Prompt history", display: "full",
      presentation: { t: "form", formId: "history-result", submitLabel: "Show",
        fields: [{ kind: "select", name: "prompt", label: "Prompt", options: matches.map((text, index) => ({
          value: String(index), label: clip(text.replace(/\s+/gu, " ").trim(), 100), preview: clip(text, PREVIEW),
        })) }] },
    }, { signal });
    if (picked.kind !== "form") return;
    const value = picked.values.prompt;
    const text = typeof value === "string" && /^\d+$/.test(value) ? matches[Number(value)] : undefined;
    if (text === undefined) return;
    const action = await present({
      ...base, title: "Prompt", display: "full",
      presentation: { t: "section", children: [
        { t: "code", text: clip(text, SHOWN) },
        { t: "actions", actions: [
          { id: "insert", label: "Add to draft", tone: "primary" },
          { id: "again", label: "Search again" },
          { id: "close", label: "Close" },
        ] },
      ] },
    }, { signal });
    if (action.kind !== "action") return;
    if (action.actionId === "insert") return text;
    if (action.actionId !== "again") return;
    label = "Search prompts";
  }
}
