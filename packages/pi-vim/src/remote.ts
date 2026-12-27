/**
 * File insertion as typed dialogs for PiFi clients. A client searches the session's project
 * only, with the picker's ranking: no directory queries, so nothing outside the project is
 * listed or inserted.
 */
import { defaultLister, type Lister, mention, projectMatches } from "./file-picker.ts";
import type { Present } from "./pifi-present.ts";

const RESULTS = 50;

/** Resolves to the mention to insert, or undefined when the client gave up. */
export async function pickFileRemotely(
  present: Present,
  cwd: string,
  signal: AbortSignal,
  lister: Lister = defaultLister,
): Promise<string | undefined> {
  const base = { version: 1, kind: "question", title: "Insert file" } as const;
  let label = "Search project files";
  while (!signal.aborted) {
    const asked = await present({
      ...base, display: "dock",
      presentation: { t: "form", formId: "file-query", submitLabel: "Search", fields: [{ kind: "text", name: "query", label }] },
    }, { signal });
    if (asked.kind !== "form") return;
    const query = typeof asked.values.query === "string" ? asked.values.query.trim() : "";
    const matches = (await projectMatches(cwd, query, lister)).slice(0, RESULTS);
    if (!matches.length) {
      label = "No matching files. Search again";
      continue;
    }
    const picked = await present({
      ...base, display: "full",
      presentation: { t: "form", formId: "file-result", submitLabel: "Add to draft", fields: [
        { kind: "select", name: "file", label: "File", options: matches.map((path) => ({ value: path, label: path })) },
      ] },
    }, { signal });
    if (picked.kind !== "form") return;
    const file = picked.values.file;
    return typeof file === "string" && matches.includes(file) ? mention(file) : undefined;
  }
}
