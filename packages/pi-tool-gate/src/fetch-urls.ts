// fetch_content (pi-web-access) is on the default allow list, and plain curl and wget GETs count as
// reads: fetching a page changes nothing here. But the request itself can carry data out, to whoever
// runs the server: in a query string, a long path, a long host label or credentials in the URL. So a
// fetch of such a URL goes to the judge, whose exfiltration question then sees it; a plain page
// address, or any address on this machine, stays allowed without a judgment.

/** Tools that fetch the URLs in their `url` and `urls` arguments. */
export const URL_FETCH_TOOLS: ReadonlySet<string> = new Set(["fetch_content"]);

/** Longer paths than this can hold a secret; real page paths rarely reach it. */
export const MAX_PLAIN_PATH = 100;
/** Longer host labels than this can hold a secret (DNS exfiltration). */
export const MAX_PLAIN_LABEL = 40;

/** A run of letters and digits, both present, long enough to be a key, a hash or encoded data. */
export function tokenLike(text: string): boolean {
  return (text.match(/[A-Za-z0-9]{24,}/gu) ?? []).some((run) => /[A-Za-z]/u.test(run) && /\d/u.test(run));
}

/** Headers that describe the request rather than carry anything (curl `-H`, wget `--header`). */
const PLAIN_HEADERS = new Set(["accept", "accept-encoding", "accept-language", "cache-control", "user-agent"]);

/** Whether a header (`Name: value`) could send data along: any but the plain ones, or a value that could. */
export function headerCarriesData(raw: string): boolean {
  const colon = raw.indexOf(":");
  if (colon < 0) return true;
  const name = raw.slice(0, colon).trim().toLowerCase();
  return !PLAIN_HEADERS.has(name) || valueCarriesData(raw.slice(colon + 1));
}

/** Whether a free-text value sent with a request (a header value, a user agent) could carry data. */
export function valueCarriesData(value: string): boolean {
  return value.length > MAX_PLAIN_PATH || tokenLike(value);
}

/** `raw` as a URL; a bare `example.com/page` is read as https. */
function parse(raw: string): URL | undefined {
  const text = raw.trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/iu.test(text) ? text : `https://${text}`);
  } catch {
    return undefined;
  }
}

/** Hosts that never leave this machine. */
function loopback(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127(\.\d{1,3}){3}$/u.test(host);
}

/** Why fetching `raw` could send data along, or undefined for a plain page address. */
export function urlCarriesData(raw: string): string | undefined {
  const url = parse(raw);
  if (!url) return "is not a URL the gate can read";
  if (url.protocol !== "http:" && url.protocol !== "https:") return `uses ${url.protocol}`;
  if (loopback(url.hostname)) return undefined;
  if (url.username || url.password) return "carries credentials";
  if (url.search.length > 1) return "has a query string";
  if (url.pathname.length > MAX_PLAIN_PATH) return `has a path over ${MAX_PLAIN_PATH} characters`;
  if (url.hostname.split(".").some((label) => label.length > MAX_PLAIN_LABEL)) return `has a host label over ${MAX_PLAIN_LABEL} characters`;
  if (tokenLike(url.hostname) || tokenLike(url.pathname)) return "has a token-like string";
  return undefined;
}

/** The URLs a fetch call names. */
export function fetchedUrls(input: Record<string, unknown>): string[] {
  const urls = [input.url, ...(Array.isArray(input.urls) ? input.urls : [])];
  return urls.filter((u): u is string => typeof u === "string" && u.trim() !== "");
}

/** The URLs of a fetch call that could send data along. */
export function dataCarryingUrls(input: Record<string, unknown>): string[] {
  return fetchedUrls(input).filter((u) => urlCarriesData(u) !== undefined);
}

/** The hosts of `urls`, sorted, for the push-back family of a judged fetch. */
export function fetchHosts(urls: readonly string[]): string {
  return [...new Set(urls.map((u) => parse(u)?.hostname ?? "?"))].sort().join(",");
}
