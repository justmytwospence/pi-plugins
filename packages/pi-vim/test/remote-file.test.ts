import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pickFileRemotely } from "../src/remote.js";
import type { PresentAnswer, PresentDialog } from "../src/pifi-present.js";

const lister = async () => ["src/", "src/index.ts", "a b.md"];

function client(answers: PresentAnswer[]) {
  const dialogs: PresentDialog[] = [];
  const present = async (dialog: PresentDialog) => {
    dialogs.push(dialog);
    return answers.shift() ?? ({ kind: "cancel" } as const);
  };
  return { dialogs, present };
}

const options = (dialog: PresentDialog) => {
  const node = dialog.presentation;
  assert.equal(node.t, "form");
  const field = node.t === "form" ? node.fields[0] : undefined;
  return field?.kind === "select" ? field.options.map((o) => o.value) : [];
};

describe("remote file insertion", () => {
  it("searches the project only and returns the quoted mention", async () => {
    const roots: string[] = [];
    const c = client([
      { kind: "form", values: { query: "md" } },
      { kind: "form", values: { file: "a b.md" } },
    ]);
    const text = await pickFileRemotely(c.present, "/p", new AbortController().signal, async (root) => {
      roots.push(root);
      return lister();
    });
    assert.equal(text, '@"a b.md" ');
    assert.deepEqual(roots, ["/p"]);
    assert.deepEqual(options(c.dialogs[1]!), ["a b.md"]);
  });

  it("cannot leave the project through a directory query or an unlisted answer", async () => {
    const roots: string[] = [];
    const c = client([
      { kind: "form", values: { query: "~/.ssh/" } },
      { kind: "form", values: { query: "" } },
      { kind: "form", values: { file: "../secret" } },
    ]);
    const text = await pickFileRemotely(c.present, "/p", new AbortController().signal, async (root) => {
      roots.push(root);
      return lister();
    });
    assert.equal(text, undefined);
    assert.deepEqual(roots, ["/p", "/p"]);
    assert.equal(c.dialogs.length, 3);
  });
});
