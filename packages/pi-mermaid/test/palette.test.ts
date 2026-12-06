import { describe, expect, it } from "vitest";
import { diagramPalette } from "../src/palette.ts";

describe("diagramPalette", () => {
  it("falls back to the dark palette", () => {
    expect(diagramPalette({ appearance: "dark", colors: {} } as never)).toEqual({
      appearance: "dark",
      canvas: "#0d1117",
      ink: "#e6edf3",
      accent: "#4493f8",
      surface: "#151b23",
    });
  });

  it("falls back to the light palette", () => {
    expect(diagramPalette({ appearance: "light", colors: {} } as never)).toEqual({
      appearance: "light",
      canvas: "#ffffff",
      ink: "#1f2328",
      accent: "#0969da",
      surface: "#f6f8fa",
    });
  });
});
