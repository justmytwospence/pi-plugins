// The diagram's colours from the Pi theme, on the terminal's own background when Pi knows it.
import { Theme } from "@earendil-works/pi-coding-agent";
import { type Color, colorToHex, colorToRgb, mixColors } from "@earendil-works/pi-tui";

export interface DiagramPalette {
  appearance: "dark" | "light";
  canvas: string;
  ink: string;
  accent: string;
  surface: string;
}

const DARK: DiagramPalette = { appearance: "dark", canvas: "#0d1117", ink: "#e6edf3", accent: "#4493f8", surface: "#151b23" };
const LIGHT: DiagramPalette = { appearance: "light", canvas: "#ffffff", ink: "#1f2328", accent: "#0969da", surface: "#f6f8fa" };

/** The terminal's default colours, but only when the terminal reported them (not Pi's guess). */
function reportedTerminalColors(theme: Theme): { foreground: Color; background: Color } | undefined {
  // A throwaway theme with every token on the terminal default resolves to the reported colours, or
  // to a guess that depends on the appearance. A reported background is the same either way.
  const probe = (appearance: "dark" | "light") => {
    const keys = Object.keys(theme.colors as Readonly<Record<string, Color>>);
    const fg = Object.fromEntries(keys.filter((key) => !key.endsWith("Bg")).map((key) => [key, ""]));
    const bg = Object.fromEntries(keys.filter((key) => key.endsWith("Bg")).map((key) => [key, ""]));
    const colors = new Theme(fg as never, bg as never, "truecolor", { appearance }).colors as Readonly<Record<string, Color>>;
    return { foreground: colors.text, background: colors.userMessageBg };
  };
  try {
    const dark = probe("dark");
    const light = probe("light");
    if (!dark.foreground || !dark.background || !light.background) return undefined;
    return colorToHex(dark.background) === colorToHex(light.background)
      ? { foreground: dark.foreground, background: dark.background }
      : undefined;
  } catch {
    return undefined;
  }
}

function luminance(color: Color): number {
  const { r, g, b } = colorToRgb(color);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

export function diagramPalette(theme: Theme): DiagramPalette {
  const appearance: "dark" | "light" = (theme as { appearance?: string }).appearance === "light" ? "light" : "dark";
  const fallback = appearance === "dark" ? DARK : LIGHT;
  let terminal: ReturnType<typeof reportedTerminalColors>;
  try {
    terminal = reportedTerminalColors(theme);
  } catch {
    terminal = undefined;
  }
  if (!terminal) return { ...fallback };
  try {
    const background = terminal.background;
    const dark = luminance(background) < 0.5;
    const matches = dark === (appearance === "dark");
    const colors = theme.colors as Readonly<Record<string, Color>>;
    const ink = matches && colors.text ? colors.text : terminal.foreground;
    const base = dark ? DARK : LIGHT;
    const hex = (color: Color | undefined, alt: string) => {
      try {
        return color ? colorToHex(color) : alt;
      } catch {
        return alt;
      }
    };
    return {
      appearance: dark ? "dark" : "light",
      canvas: hex(background, base.canvas),
      ink: hex(ink, base.ink),
      accent: hex(matches ? colors.accent : undefined, dark ? "#7aa2f7" : "#0969da"),
      surface: hex(mixColors(background, ink, 0.12), base.surface),
    };
  } catch {
    return { ...fallback };
  }
}
