// pi-mermaid: real Mermaid diagrams in the chat. The `show_mermaid` tool renders Mermaid source as a
// picture without a browser (Merman and resvg, both WASM). The diagram is drawn in the transcript by
// an entry renderer: live (zoom, pan, click links) on Kitty-graphics terminals, one picture elsewhere.
// The model gets the picture too, so it can check what it drew.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { DiagramComponent, type DiagramEntry, disposeDiagrams, latestDiagram } from "./diagram-component.ts";
import { Painter } from "./painter.ts";
import { diagramPalette } from "./palette.ts";
import { disposeEngine, previewPng, renderDiagram } from "./render.ts";

export const ENTRY = "pi-mermaid.diagram";
const TOOL = "show_mermaid";

export default function (pi: ExtensionAPI): void {
  let tuiRef: unknown;
  let inspectOff: (() => void) | undefined;
  const components = new Map<string, DiagramComponent>();

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    ctx.ui.setWidget("pi-mermaid-tui", (tui) => {
      tuiRef = tui;
      return { render: () => [], invalidate() {} };
    });
  });

  pi.on("session_shutdown", async () => {
    inspectOff?.();
    inspectOff = undefined;
    disposeDiagrams();
    components.clear();
    Painter.for(tuiRef)?.retire();
    await disposeEngine();
  });

  pi.registerEntryRenderer<DiagramEntry>(ENTRY, (entry, _options, theme) => {
    if (!entry.data?.source) return undefined;
    const known = components.get(entry.id);
    if (known) return known;
    const component = new DiagramComponent(entry.data, theme, () => (tuiRef as { requestRender?: () => void } | undefined)?.requestRender?.(), () => tuiRef);
    components.set(entry.id, component);
    return component;
  });

  pi.registerTool({
    name: TOOL,
    label: "Mermaid diagram",
    description:
      "Show a Mermaid diagram (flowchart, sequence, class, state, ER, gantt, pie, mindmap, timeline and the other Mermaid 12 types) in the chat as a real picture; on Kitty-graphics terminals the user can zoom, pan and follow its click links. You also get the picture back, so check that it reads well.",
    promptSnippet: "Show a real (rendered, zoomable) Mermaid diagram in the chat",
    promptGuidelines: [
      "Use show_mermaid to show the user a diagram (architecture, flow, sequence, states, data model, timeline) as a real picture, instead of ASCII art or an unrendered mermaid code block.",
      'Pass show_mermaid only the Mermaid source, without a code fence; if it reports a parse error, fix the source and call it again. Mermaid `click <node> "<url>" "<tooltip>"` lines make nodes the user can open.',
    ],
    parameters: Type.Object({
      source: Type.String({ description: "Mermaid diagram source, starting with its type (flowchart TD, sequenceDiagram, ...), without a code fence" }),
      title: Type.Optional(Type.String({ description: "A short caption shown above the diagram" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const palette = diagramPalette(ctx.ui.theme);
      const diagram = await renderDiagram(params.source, palette, signal);
      const preview = await previewPng(diagram, palette.canvas);
      const title = params.title?.trim();
      if (ctx.hasUI) pi.appendEntry<DiagramEntry>(ENTRY, { source: params.source, ...(title ? { title } : {}) });
      return {
        content: [
          {
            type: "text" as const,
            text: `Showed the ${diagram.diagramType ?? "Mermaid"} diagram${title ? ` "${title}"` : ""} in the chat (${preview.width}×${preview.height} px). Its picture follows.`,
          },
          { type: "image" as const, data: preview.png.toString("base64"), mimeType: "image/png" },
        ],
        details: { diagramType: diagram.diagramType, width: preview.width, height: preview.height },
      };
    },
    renderResult(result, _options, theme) {
      const first = result.content.find((c) => c.type === "text") as { text: string } | undefined;
      return new Text(theme.fg("dim", first?.text ?? ""), 0, 0);
    },
  });

  const inspect = (ui: ExtensionContext["ui"]): boolean => {
    const diagram = latestDiagram();
    if (!diagram?.startInspect()) return false;
    inspectOff?.();
    inspectOff = ui.onTerminalInput((data) => {
      if (!diagram.inspecting) {
        inspectOff?.();
        inspectOff = undefined;
        return undefined;
      }
      const more = diagram.key(data);
      if (!more) {
        inspectOff?.();
        inspectOff = undefined;
        ui.setStatus("mermaid-inspect", undefined);
      }
      return { consume: true };
    });
    ui.setStatus("mermaid-inspect", "diagram: arrows/hjkl pan · +/- zoom · tab links · enter open · 0 reset · esc done");
    return true;
  };

  pi.registerCommand("mermaid", {
    description: "Mermaid diagrams: /mermaid inspect drives the newest one from the keyboard",
    getArgumentCompletions: (prefix) => ("inspect".startsWith(prefix.trim()) ? [{ value: "inspect", label: "inspect", description: "Pan, zoom and open links with the keyboard" }] : null),
    handler: async (args, ctx) => {
      const word = args.trim().split(/\s+/u)[0] ?? "";
      if (word && word !== "inspect") {
        ctx.ui.notify(`mermaid: unknown subcommand "${word}". Use /mermaid inspect.`, "warning");
        return;
      }
      if (!inspect(ctx.ui)) ctx.ui.notify("mermaid: no live diagram in the transcript (the show_mermaid tool draws one)", "info");
    },
  });
}
