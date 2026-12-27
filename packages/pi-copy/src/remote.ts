/**
 * /yank and /copy-mode as typed dialogs for PiFi clients: a query, a result picker and the
 * whole piece. The client copies with its own clipboard (the code block's copy control); the
 * host clipboard is never touched. Only this session's pieces are sent, never past searches.
 */
import type { Present } from "./pifi-present.ts";

const RESULTS = 50;
/** With `RESULTS`, and for `SHOWN`, below the 256 KiB a typed dialog may take, at 3 bytes a character. */
const PREVIEW = 1_200;
/** Display bound only: a piece added to the draft is always whole. */
const SHOWN = 80_000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** What a client can pick from; the first list is the initial one. */
export interface RemoteSource<T extends { text: string; lang?: string }> {
  /** Prefix of the form ids. */
  id: string;
  title: string;
  placeholder: string;
  lists: { value: string; label: string; pieces(): readonly T[] }[];
  match(pieces: readonly T[], query: string): readonly T[];
  label(piece: T): string;
  /** What a result shows before it is picked, when that is not the start of the piece. */
  excerpt?(piece: T): string;
}

/** Resolves to the piece to add to the draft, or undefined when the client is done. */
export async function pickRemotely<T extends { text: string; lang?: string }>(
  present: Present,
  source: RemoteSource<T>,
  signal: AbortSignal,
): Promise<string | undefined> {
  const base = { version: 1, kind: "question", title: source.title } as const;
  let label = "Search";
  while (!signal.aborted) {
    const asked = await present({
      ...base, display: "dock",
      presentation: { t: "form", formId: `${source.id}-query`, submitLabel: "Search", fields: [
        { kind: "text", name: "query", label, placeholder: source.placeholder },
        { kind: "select", name: "list", label: "List", initial: source.lists[0]!.value,
          options: source.lists.map((list) => ({ value: list.value, label: list.label })) },
      ] },
    }, { signal });
    if (asked.kind !== "form") return;
    const query = typeof asked.values.query === "string" ? asked.values.query.trim() : "";
    const list = source.lists.find((entry) => entry.value === asked.values.list) ?? source.lists[0]!;
    const matches = source.match(list.pieces(), query).slice(0, RESULTS);
    if (!matches.length) {
      label = "No matches. Search again";
      continue;
    }
    const picked = await present({
      ...base, display: "full",
      presentation: { t: "form", formId: `${source.id}-result`, submitLabel: "Show", fields: [
        { kind: "select", name: "piece", label: "Piece", options: matches.map((piece, index) => ({
          value: String(index), label: clip(source.label(piece), 100), preview: clip(source.excerpt?.(piece) ?? piece.text, PREVIEW),
        })) },
      ] },
    }, { signal });
    if (picked.kind !== "form") return;
    const value = picked.values.piece;
    const piece = typeof value === "string" && /^\d+$/.test(value) ? matches[Number(value)] : undefined;
    if (!piece) return;
    const action = await present({
      ...base, display: "full",
      presentation: { t: "section", children: [
        { t: "code", text: clip(piece.text, SHOWN), ...(piece.lang ? { lang: piece.lang } : {}) },
        ...(piece.text.length > SHOWN
          ? [{ t: "text" as const, text: `Only the first ${SHOWN} of ${piece.text.length} characters are shown. Add to draft takes all of them.` }]
          : []),
        { t: "actions", actions: [
          { id: "insert", label: "Add to draft" },
          { id: "again", label: "Pick another" },
          { id: "close", label: "Done", tone: "primary" },
        ] },
      ] },
    }, { signal });
    if (action.kind !== "action") return;
    if (action.actionId === "insert") return piece.text;
    if (action.actionId !== "again") return;
    label = "Search";
  }
}
