import { describe, expect, it } from "vitest";
import { marker } from "../src/painter.ts";

describe("painter namespace", () => {
  it("uses its own marker colour", () => {
    expect(marker(1).startsWith("\x1b[38;2;8;")).toBe(true);
  });
});
