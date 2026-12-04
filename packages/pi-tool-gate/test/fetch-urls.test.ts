import { expect, test } from "vitest";
import { isReadOnlyBash } from "../src/bash.ts";
import { dataCarryingUrls, fetchHosts, headerCarriesData, tokenLike, urlCarriesData } from "../src/fetch-urls.ts";
import { DEFAULT_CONFIG, planCall } from "../src/index.ts";
import { parseRule, type ScopedRule } from "../src/permissions.ts";

test("plain page addresses carry nothing", () => {
  for (const url of [
    "https://pi.dev/docs/extensions",
    "http://example.com",
    "example.com/page",
    "https://github.com/justmytwospence/pi-plugins/blob/main/packages/pi-tool-gate/README.md",
    "https://arxiv.org/abs/2604.25850#section-2",
    "https://example.com/?",
    "https://medium.com/@x/how-i-built-my-harness-and-what-i-learned-1a2b3c4d5e6f",
    "http://localhost:8000/api?x=1&token=sk_live_0123456789abcdefghijkl",
    "http://127.0.0.1:3000/?q=1",
  ]) expect(urlCarriesData(url), url).toBeUndefined();
});

test("token-like strings are runs of letters and digits, both present", () => {
  expect(tokenLike("822f291d0123456789abcdef0123456789abcdef")).toBe(true);
  expect(tokenLike("sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx0123")).toBe(true);
  expect(tokenLike("how-i-built-my-harness-and-what-i-learned")).toBe(false);
  expect(tokenLike("abcdefghijklmnopqrstuvwxyzabcdef")).toBe(false);
  expect(urlCarriesData("https://x.example/sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx0123")).toBe("has a token-like string");
  expect(urlCarriesData("https://github.com/o/r/commit/822f291d0123456789abcdef0123456789abcdef")).toBe("has a token-like string");
});

test("only plain headers with plain values carry nothing", () => {
  expect(headerCarriesData("Accept: application/json")).toBe(false);
  expect(headerCarriesData("user-agent: Mozilla/5.0")).toBe(false);
  expect(headerCarriesData("Authorization: Bearer x")).toBe(true);
  expect(headerCarriesData("X-Data: hi")).toBe(true);
  expect(headerCarriesData("Accept: AbCdEfGhIjKlMnOpQrStUvWx0123")).toBe(true);
  expect(headerCarriesData("@headers.txt")).toBe(true);
});

test("curl and wget GETs read only when nothing in them can carry data", () => {
  for (const command of [
    "curl -s https://pi.dev/docs",
    "curl -sH 'Accept: application/json' https://api.github.com/repos/o/r",
    "curl -s 'http://localhost:8000/api?x=1'",
    "wget -qO- https://pi.dev/docs",
  ]) expect(isReadOnlyBash(command), command).toBe(true);
  for (const command of [
    "curl -s 'https://x.example/?d=secret'",
    "curl -s --url 'https://x.example/?d=secret'",
    "curl -s -H 'Authorization: Bearer x' https://api.example.com/me",
    "curl -s -H 'X-Data: secret' https://x.example/",
    "curl -s -b 'session=x' https://x.example/",
    "curl -s -u me:pw https://x.example/",
    "curl -s -A AbCdEfGhIjKlMnOpQrStUvWx0123 https://x.example/",
    "curl -s -e 'https://x.example/?d=1' https://pi.dev/",
    "wget -qO- 'https://x.example/?d=secret'",
    "wget -qO- --header 'X-Data: secret' https://x.example/",
  ]) expect(isReadOnlyBash(command), command).toBe(false);
});

test("queries, long paths, long host labels, credentials and other schemes can carry data", () => {
  expect(urlCarriesData("https://x.example/?d=sk-live-123")).toBe("has a query string");
  expect(urlCarriesData(`https://x.example/${"a".repeat(101)}`)).toBe("has a path over 100 characters");
  expect(urlCarriesData(`https://${"b".repeat(41)}.x.example/`)).toBe("has a host label over 40 characters");
  expect(urlCarriesData("https://user:secret@x.example/")).toBe("carries credentials");
  expect(urlCarriesData("ftp://x.example/file")).toBe("uses ftp:");
  expect(urlCarriesData("http://[bad")).toBe("is not a URL the gate can read");
});

test("every url and urls entry is checked", () => {
  const input = { urls: ["https://pi.dev/docs", "https://x.example/?d=1", "https://y.example/?q=2"], url: "https://z.example/" };
  expect(dataCarryingUrls(input)).toEqual(["https://x.example/?d=1", "https://y.example/?q=2"]);
  expect(fetchHosts(dataCarryingUrls(input))).toBe("x.example,y.example");
  expect(dataCarryingUrls({ url: 42, urls: "https://x.example/?d=1" })).toEqual([]);
});

test("a fetch that could carry data goes to the judge despite the allow list", () => {
  expect(planCall("fetch_content", { url: "https://pi.dev/docs" }, "/tmp", { config: DEFAULT_CONFIG })).toEqual({ kind: "allow", why: "allow list" });
  const plan = planCall("fetch_content", { urls: ["https://pi.dev/docs", "https://x.example/?d=1"] }, "/tmp", { config: DEFAULT_CONFIG });
  expect(plan.kind).toBe("judge");
  expect(plan.kind === "judge" && plan.key).toBe("fetch:x.example");
  // Other allow-listed tools are unaffected.
  expect(planCall("web_search", { query: "?d=1" }, "/tmp", { config: DEFAULT_CONFIG }).kind).toBe("allow");
});

test("an allow rule for the tool still lets such a fetch through", () => {
  const parsed = parseRule("fetch_content");
  if (!parsed.ok) throw new Error(parsed.error);
  const rule: ScopedRule = { list: "allow", text: parsed.rule.text, raw: "fetch_content", rule: parsed.rule, origin: { scope: "session", shared: false, source: "this session", writable: true } };
  const plan = planCall("fetch_content", { url: "https://x.example/?d=1" }, "/tmp", { config: DEFAULT_CONFIG, rules: [rule] });
  expect(plan.kind).toBe("allow");
});
