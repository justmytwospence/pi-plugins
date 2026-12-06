# pi-mermaid

Real Mermaid diagrams in the Pi chat, with no browser.

The agent's `show_mermaid` tool takes Mermaid source (flowchart, sequence, class, state, ER, gantt, pie, mindmap, timeline and the other Mermaid 12 types) and draws it in the transcript as a picture in your Pi theme's colors. The agent gets the picture back too, so it can check that the diagram reads well, and it sees parse errors and fixes them.

- **Kitty-graphics terminals (Ghostty, Kitty, herdr inside one):** the diagram is live. The wheel zooms at the pointer, a drag pans, a double-click resets, hovering a node with a Mermaid `click` link shows the link and its tooltip, and clicking it opens it. `/mermaid inspect` drives the newest diagram from the keyboard: arrows or `hjkl` pan, `+`/`-` zoom, `0` resets, Tab walks the links, Enter opens one, Esc ends.
- **Other terminals that show images (iTerm2):** one static picture.
- **No images:** a one-line note.

Mouse control needs a terminal that reports the mouse to Pi; the keyboard mode works regardless.

## Requirements

- A sans font file: Arial on macOS, DejaVu Sans on most Linux systems, or any `.ttf` named by `PI_MERMAID_FONT`.
- Dependencies are suite dependencies: `@mermanjs/node-wasm` (Merman, Mermaid 12 in Rust, as WebAssembly) and `@resvg/resvg-wasm`. No network, no browser, no model calls.

## Cost

One PNG (at most 1568 px on its long side) enters the model's context per `show_mermaid` call.

## Interactions

Diagram fences in prose keep pi-markdown-extras' box-drawing art. pi-marimo's live charts and this component each ship their own copy of the flicker-free painter and coexist on one terminal. pi-tool-gate lets `show_mermaid` through in every workflow, since it only renders.
