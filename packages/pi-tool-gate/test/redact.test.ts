import { describe, expect, it } from "vitest";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { redactResult, redactText } from "../src/redact.ts";

const event = (content: unknown, details: unknown = {}, structuredContent: unknown = {}) => ({
  type: "tool_result", toolName: "custom", toolCallId: "parent/1", input: {}, content, details, structuredContent, isError: true,
}) as ToolResultEvent;

describe("tool result redaction", () => {
  it("masks labeled values and credential formats without masking placeholders or public data", () => {
    const token = "ghp_" + "a".repeat(24);
    const input = `export API_KEY='synthetic-value'\n{"accessToken":"synthetic-value"}\nAuthorization: Bearer synthetic-value\nhttps://user:synthetic-value@example.org\n${token}\nPUBLIC_KEY=visible\nAPI_KEY=$OTHER\nAPI_KEY=example`;
    const result = redactText(input);
    expect(result).not.toContain("synthetic-value");
    expect(result).not.toContain(token);
    expect(result).toContain("PUBLIC_KEY=visible");
    expect(result).toContain("API_KEY=$OTHER");
    expect(result).toContain("API_KEY=example");
    expect(redactText(result)).toBe(result);
  });
  it("keeps empty assignments and adjacent variables separate, including escaped and multiline quotes", () => {
    expect(redactText("PASSWORD=\nNEXT=visible")).toBe("PASSWORD=\nNEXT=visible");
    expect(redactText("PASSWORD=synthetic NEXT=visible")).toBe("PASSWORD=[REDACTED] NEXT=visible");
    expect(redactText('PASSWORD="one\\\"two" NEXT=visible')).toBe('PASSWORD="[REDACTED]" NEXT=visible');
    expect(redactText('PASSWORD="first\nsecond" NEXT=visible')).toBe('PASSWORD="[REDACTED]" NEXT=visible');
    expect(redactText('{\\"apiKey\\":\\"synthetic\\"}')).not.toContain("synthetic");
  });
  it("recognizes token families, registry auth, JWT and age keys", () => {
    const values = ["npm_" + "a".repeat(24), "github_pat_" + "b".repeat(24), "sk-" + "c".repeat(24), "sk_live_" + "d".repeat(24), "sk_test_" + "e".repeat(24), "eyJ" + "a".repeat(8) + "." + "b".repeat(8) + "." + "c".repeat(8), "AGE-SECRET-KEY-1" + "A".repeat(30)];
    for (const value of values) expect(redactText(value)).toBe("[REDACTED]");
    expect(redactText("//registry.example/:_authToken=synthetic")).toBe("//registry.example/:_authToken=[REDACTED]");
    expect(redactText('{"key":"visible","API_KEY":"$ENV"}')).toBe('{"key":"visible","API_KEY":"$ENV"}');
  });
  it("masks complete and truncated private blocks", () => {
    expect(redactText("-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----" )).toBe("[REDACTED]");
    expect(redactText("-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic")).toBe("[REDACTED]");
    expect(redactText("-----BEGIN PUBLIC KEY-----\nvisible")).toContain("visible");
  });
  it("copies nested changed branches, preserves images and forwards structured content", () => {
    const image = { type: "image", data: "synthetic", mimeType: "image/png" };
    const original = event([{ type: "text", text: "TOKEN=synthetic" }, image], { nested: { apiKey: "synthetic" } }, { password: "synthetic" });
    const result = redactResult(original)!;
    expect(result.content?.[1]).toBe(image);
    expect(result.details).toEqual({ nested: { apiKey: "[REDACTED]" } });
    expect(result.structuredContent).toEqual({ password: "[REDACTED]" });
    expect(original.details).toEqual({ nested: { apiKey: "synthetic" } });
    expect(redactResult(event([{ type: "text", text: "plain" }]))).toBeUndefined();
  });
  it("withholds unsafe and cyclic results without invoking accessors", () => {
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    expect(redactResult(event([], cycle))?.isError).toBe(true);
    const obj = Object.defineProperty({}, "password", { get() { throw new Error("must not run"); }, enumerable: true });
    expect(redactResult(event([], obj))?.content?.[0]).toEqual({ type: "text", text: "[tool output withheld: redaction failed]" });
  });
  it("handles large adversarial nonmatches", () => {
    for (const value of ["a".repeat(100_000), "Authorization ".repeat(10_000), "https://" + "a".repeat(100_000)]) expect(redactText(value)).toBe(value);
  });
});
