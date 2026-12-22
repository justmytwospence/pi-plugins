import { expect, test } from "vitest";
import { unwrapPaste } from "../src/unwrap.ts";

const prose = (text: string) => unwrapPaste(text, "prose");

test("prose: paragraphs join, blank lines and explicit breaks stay", () => {
  expect(prose("one\ntwo\r\nthree\n\n\nfour\rfive\n")).toBe("one two three\n\n\nfour five\n");
  expect(prose("break here  \nnext\nand here\\\nlast")).toBe("break here  \nnext and here\\\nlast");
  expect(prose("a hyphen-\nated word")).toBe("a hyphen- ated word");
  expect(prose("")).toBe("");
});

test("prose: structure keeps its lines", () => {
  for (const text of [
    "```sh\nls\npwd\n```", "~~~\na\n```\nb\n~~~", "```\nnever closed\nstill code",
    "# Title\ntext", "> quoted\n> more", "- one\n- two\n* three\n1. four\n2) five", "| a | b |\n|---|---|\n| 1 | 2 |", "a | b\n--|--\n1 | 2",
    "text\n---\nmore", "text\n***\nmore", "Heading\n===\nmore", "    indented\n    code", "\tdef f():\n\t\treturn",
    "diff --git a/x b/x\nindex 12ab..34cd 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new",
  ]) expect(prose(text), text).toBe(text);
  expect(prose("intro\nwrapped\n- item\nafter\nwrapped")).toBe("intro wrapped\n- item\nafter wrapped");
  expect(prose("````\n```\ncode\n````\nplain\ntext")).toBe("````\n```\ncode\n````\nplain text");
});

test("prose cannot tell columns of code from a paragraph: that is what the preview is for", () => {
  expect(prose("const a = 1;\nconst b = 2;")).toBe("const a = 1; const b = 2;");
});

test("token: one URL or path per paragraph", () => {
  expect(unwrapPaste("https://x.io/a/\n  long/pa\n th?q=1\n\n/usr/\nlocal/bin", "token")).toBe("https://x.io/a/long/path?q=1\n\n/usr/local/bin");
});

test("command: one command per paragraph, without the backslashes that continued it", () => {
  expect(unwrapPaste("docker run \\\n  --rm \\\n  image\n\nls\n-la", "command")).toBe("docker run --rm image\n\nls -la");
  // An even run is escaped backslashes, and the last line has nothing to continue.
  expect(unwrapPaste("echo a\\\\\nb", "command")).toBe("echo a\\\\ b");
  expect(unwrapPaste("echo a\\\\\\\nb", "command")).toBe("echo a\\\\ b");
  expect(unwrapPaste("echo a \\", "command")).toBe("echo a \\");
  expect(unwrapPaste("echo a \\\n\necho b", "command")).toBe("echo a \\\n\necho b");
});
