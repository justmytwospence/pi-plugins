// Undo line breaks another program's copy put into text: the repair behind /paste-unwrap. Pure and
// deliberately plain, because what comes out is shown for editing before anything uses it.

export type UnwrapMode = "prose" | "token" | "command";
export const UNWRAP_MODES: readonly UnwrapMode[] = ["prose", "token", "command"];

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DIFF = /^(?:diff |index [0-9a-f]+\.\.|@@ |--- |\+\+\+ )/;
/** Lines whose own break means something: indented, headings, quotes, lists, tables and rules. */
const STRUCTURED = /^(?:\s|#{1,6}(?:\s|$)|>|[-*+]\s|\d{1,9}[.)]\s|\||[-=]+\s*$|([-*_])(?:\s*\1){2,}\s*$)|\s\|\s/;

/** Join wrapped paragraphs; keep every line that looks like structure. */
function unwrapProse(lines: readonly string[]): string[] {
  const out: string[] = [];
  let fence: string | undefined;
  let diff = false;
  let open = false; // the last line out is ordinary text that the next one may continue
  for (const line of lines) {
    if (!line.trim()) {
      if (!fence) diff = false;
      out.push(line);
      open = false;
      continue;
    }
    const mark = FENCE.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && !line.trim().slice(mark.length)) fence = undefined;
    } else if (mark) fence = mark;
    else {
      diff ||= DIFF.test(line);
      if (!diff && !STRUCTURED.test(line)) {
        if (open) out.push(`${out.pop()!.trimEnd()} ${line}`);
        else out.push(line);
        open = !/(?: {2}|\\)$/.test(line); // Markdown's explicit breaks
        continue;
      }
    }
    out.push(line);
    open = false;
  }
  return out;
}

/** Join the lines of each paragraph into one, keeping the blank lines between them. */
function joinParagraphs(lines: readonly string[], join: (rows: string[]) => string): string[] {
  const out: string[] = [];
  let rows: string[] = [];
  const flush = () => { if (rows.length) out.push(join(rows)); rows = []; };
  for (const line of lines) {
    if (line.trim()) rows.push(line.trim());
    else { flush(); out.push(line); }
  }
  flush();
  return out;
}

/**
 * Text with the breaks of its wrapping removed. `prose` joins the lines of ordinary paragraphs with
 * a space; `token` joins each paragraph's lines with nothing, for one broken URL or path; `command`
 * joins them with a space and drops the backslashes that continued them.
 */
export function unwrapPaste(input: string, mode: UnwrapMode): string {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  if (mode === "prose") return unwrapProse(lines).join("\n");
  if (mode === "token") return joinParagraphs(lines, (rows) => rows.join("")).join("\n");
  return joinParagraphs(lines, (rows) => rows.map((row, i) => {
    const slashes = /\\*$/.exec(row)![0].length;
    return i < rows.length - 1 && slashes % 2 ? row.slice(0, -1).trimEnd() : row;
  }).join(" ")).join("\n");
}
