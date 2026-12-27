// Copy mode's transcript as whole pieces, for clients that pick instead of moving a cursor: each
// message, tool call and shell command of the snapshot, searched with the same patterns as `/`
// and copied with the same wrap joining as a whole-line yank.
import type { RemoteSource } from "../remote.ts";
import type { Block, Snapshot } from "./snapshot.ts";
import { compile, extract, findAll } from "./text.ts";

export interface TranscriptPiece {
  kind: Block["kind"];
  error: boolean;
  text: string;
  /** The text from the first line that matched the search. */
  from?: string;
}

const NAME: Record<Block["kind"], string> = { user: "you", assistant: "reply", tool: "tool", bash: "shell", other: "other" };

/** The snapshot's blocks, newest first. */
export function transcriptPieces(snap: Snapshot): TranscriptPiece[] {
  return snap.blocks.flatMap((block) => {
    const text = extract(snap.plain, { row: block.start, col: 0 }, { row: block.end - 1, col: 0 }, true, snap.joins)
      .replace(/^(?:[ \t]*\n)+/u, "").trimEnd();
    return block.end > block.start && text ? [{ kind: block.kind, error: block.error, text }] : [];
  }).reverse();
}

export function matchPieces(pieces: readonly TranscriptPiece[], query: string): TranscriptPiece[] {
  const pattern = compile(query);
  if (!pattern) return [...pieces];
  return pieces.flatMap((piece) => {
    const lines = piece.text.split("\n");
    const first = findAll(lines, pattern)[0];
    return first ? [{ ...piece, from: lines.slice(first.row).join("\n") }] : [];
  });
}

/** `snapshot` is read once, when the client first searches. */
export function copyModeSource(snapshot: () => Snapshot): RemoteSource<TranscriptPiece> {
  let all: TranscriptPiece[] | undefined;
  const list = (value: string, label: string, keep: (piece: TranscriptPiece) => boolean) =>
    ({ value, label, pieces: () => (all ??= transcriptPieces(snapshot())).filter(keep) });
  return {
    id: "copy-mode",
    title: "Copy from the transcript",
    placeholder: "Text or regular expression; blank lists everything",
    lists: [
      list("all", "All, newest first", () => true),
      list("user", "Your prompts", (piece) => piece.kind === "user"),
      list("assistant", "Replies", (piece) => piece.kind === "assistant"),
      list("tool", "Tool calls and shell commands", (piece) => piece.kind === "tool" || piece.kind === "bash"),
      list("error", "Errors", (piece) => piece.error),
    ],
    match: matchPieces,
    label: (piece) => `${NAME[piece.kind]}${piece.error ? " (error)" : ""} · ${(piece.from ?? piece.text).slice(0, 400).replace(/\s+/gu, " ").trim()}`,
    excerpt: (piece) => piece.from ?? piece.text,
  };
}
