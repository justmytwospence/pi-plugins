import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";

const MARK = "[REDACTED]";
const sensitive = /^(?!(?:.*_)?PUBLIC_KEY$)(?:.*_(?:KEY|TOKEN|PASSWORD|SECRET|PASSPHRASE|DATABASE_URL)|PASSWORD|TOKEN|SECRET|DATABASE_URL|apiKey|accessToken|refreshToken|clientSecret|_authToken)$/i;
const placeholder = /^(?:\[REDACTED\]|\$[A-Za-z_][\w]*|\$\{[A-Za-z_][\w]*\}|(?:<[^>]+>|\*+|x{3,}|example|placeholder|changeme|your[_-].*|dummy|test))$/i;
function mask(value: string): string {
  return !value || placeholder.test(value) ? value : MARK;
}

/** Deterministic, bounded passes; no state or external credential lookup. */
export function redactText(input: string): string {
  // Scan PEM blocks without a backtracking multiline expression, including incomplete blocks.
  let text = "", pos = 0;
  const begin = /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY)-----/g;
  for (let m; (m = begin.exec(input));) {
    const label = m[0].slice(11, -5);
    const end = input.indexOf(`-----END ${label}-----`, begin.lastIndex);
    const stop = end < 0 ? input.length : end + `-----END ${label}-----`.length;
    text += input.slice(pos, m.index) + MARK;
    pos = stop; begin.lastIndex = stop;
  }
  text += input.slice(pos);
  // JSON (including JSON escaped once in a surrounding text string).
  text = text.replace(/(\\?"|')([A-Za-z_][\w]*)(\1\s*:\s*)(\\?"|')((?:\\.|[^\\\r\n"'])*)(\4)/g,
    (all, q, key, sep, vq, value, close) => sensitive.test(key) ? q + key + sep + vq + mask(value) + close : all);
  // dotenv, shell and npm registry assignments; keep quotes and punctuation.
  text = text.replace(/(^|[\s;])((?:export[ \t]+)?(?:[A-Za-z_][\w]*|\/\/[^\s=]+:_authToken)[ \t]*=[ \t]*)("(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s;"']+)/gm,
    (all, lead, assignment, value) => {
      const key = assignment.replace(/^export[ \t]+/, "").split("=")[0].trim();
      if (!sensitive.test(key) && !key.toLowerCase().endsWith(":_authtoken")) return all;
      const quoted = value[0] === '"' || value[0] === "'";
      return lead + assignment + (quoted ? value[0] + mask(value.slice(1, -1)) + value.at(-1) : mask(value));
    });
  text = text.replace(/\b(Authorization[ \t]*:[ \t]*(?:Bearer|Basic)[ \t]+)([^\s,;]+)/gi, (_m, prefix, value) => prefix + mask(value));
  text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@]+:)([^\s\/@]+)(@)/gi, (_m, a, value, b) => a + mask(value) + b);
  text = text.replace(/\b(?:npm_|gh[pousr]_|github_pat_|sk_live_|sk_test_|sk-)[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, MARK);
  text = text.replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, MARK);
  text = text.replace(/\bAGE-SECRET-KEY-1[0-9A-Z]{20,}\b/g, MARK);
  return text;
}

/** Copy only changed JSON branches, rejecting accessors, cycles and non-JSON objects. */
function clean(value: unknown, key: string, active: Set<object>, depth: number): unknown {
  if (typeof value === "string") return sensitive.test(key) ? mask(value) : redactText(value);
  if (value === null || typeof value === "boolean" || typeof value === "number" || value === undefined) return value;
  if (typeof value !== "object" || depth > 64 || active.has(value)) throw new Error();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null && proto !== Array.prototype) throw new Error();
  active.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const out: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : Object.create(proto);
  let changed = false;
  for (const name of Reflect.ownKeys(descriptors)) {
    if (typeof name !== "string") throw new Error();
    const d = descriptors[name];
    if (!("value" in d)) throw new Error();
    if (Array.isArray(value) && name === "length") continue;
    const next = clean(d.value, name, active, depth + 1);
    if (next !== d.value) changed = true;
    Object.defineProperty(out, name, { ...d, value: next });
  }
  active.delete(value);
  return changed ? out : value;
}

export function redactResult(event: ToolResultEvent) {
  try {
    if (!Array.isArray(event.content) || Object.getPrototypeOf(event.content) !== Array.prototype) throw new Error();
    const arrayDescriptors = Object.getOwnPropertyDescriptors(event.content);
    if (Reflect.ownKeys(arrayDescriptors).some(key => typeof key !== "string" || !("value" in arrayDescriptors[key]))) throw new Error();
    const content = event.content.map(block => {
      if (!block || typeof block !== "object" || Object.getPrototypeOf(block) !== Object.prototype) throw new Error();
      const descriptors = Object.getOwnPropertyDescriptors(block);
      if (Reflect.ownKeys(descriptors).some(key => typeof key !== "string" || !("value" in descriptors[key]))) throw new Error();
      if (descriptors.type?.value === "image") return block;
      if (descriptors.type?.value !== "text" || typeof descriptors.text?.value !== "string") throw new Error();
      return { ...block, text: redactText(descriptors.text.value) };
    });
    const changed = content.some((block, i) => block.type === "text" && block.text !== (event.content[i] as { text?: string }).text);
    const details = clean(event.details, "", new Set(), 0);
    const structured = clean(event.structuredContent, "", new Set(), 0) as typeof event.structuredContent;
    if (!changed && details === event.details && structured === event.structuredContent) return undefined;
    return { ...(changed ? { content, structuredContent: structured } : structured !== event.structuredContent ? { structuredContent: structured } : {}), ...(details !== event.details ? { details } : {}) };
  } catch {
    return { content: [{ type: "text" as const, text: "[tool output withheld: redaction failed]" }], details: {}, structuredContent: {}, isError: true };
  }
}
