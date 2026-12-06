---
title: pi-mermaid
description: Show real Mermaid diagrams in chat as pictures, live and zoomable on Kitty-graphics terminals, rendered locally with no browser.
plugin: pi-mermaid
---

## Quick reference

- **Use it for:** Seeing a flowchart, sequence, state, ER, gantt, pie or other Mermaid diagram as a real picture in the transcript, and zooming, panning and following its links.
- **Enable:** Select `packages/pi-mermaid/src/index.ts` with [`pi config`](/guides/install/#enable-an-explicit-subset).
- **Controls:** The agent's `show_mermaid` tool (`source`, optional `title`). Mouse over a live diagram: wheel zooms, drag pans, double-click resets, click follows a link. `/mermaid inspect`: arrows or `hjkl` pan, `+`/`-` zoom, `0` reset, Tab and Shift+Tab walk links, Enter opens one, Esc ends.
- **Settings:** `PI_MERMAID_FONT` names a `.ttf` file for diagram text; otherwise Arial (macOS) or DejaVu Sans (Linux) is used.
- **Requirements, cost & privacy:** `@mermanjs/node-wasm` and `@resvg/resvg-wasm` (suite dependencies) and a sans font file. Local CPU only; no network, browser or model calls of its own. One PNG (at most 1568 px on its long side) enters the model's context per call.
- **Integrations & limits:** The live view needs Kitty graphics (Ghostty, Kitty, herdr inside one); other image terminals get one static picture. Optional: pi-tool-gate allows the tool in every workflow; pi-markdown-extras still draws diagram fences in prose as box-drawing art.

## What it does

`pi-mermaid` registers `show_mermaid`. The agent passes Mermaid source, optionally without a code fence, and a short title. The tool draws the diagram in your Pi theme's colors on the terminal's own background, adds a transcript entry that shows it, and returns a picture to the agent so it can check the result. A parse error comes back as the tool's error with Mermaid's message, and the agent corrects the source and calls again.

The entry is stored in the session, so the diagram is drawn again after a restart.

## Live diagrams

On a Kitty-graphics terminal the diagram is a live image, drawn the way [pi-marimo](https://github.com/justmytwospence/pi-marimo) draws live charts: each frame is uploaded out of band and placed above the old one, so panning and zooming do not flicker.

| Gesture | Effect |
|---|---|
| Wheel over the diagram | Zoom in or out at the pointer |
| Drag | Pan |
| Double-click | Reset zoom and position |
| Hover a node with a `click` link | Outline the node and show the link and tooltip below |
| Click such a node | Open the link (`open` on macOS, `xdg-open` elsewhere) |

Links come from Mermaid's `click <node> "<url>" "<tooltip>"` lines; only `http`, `https` and `file` links are followed. The keyboard mode, `/mermaid inspect`, does the same without the mouse and needs no mouse reporting from the terminal.

## Rendering

[Merman](https://github.com/Latias94/merman), a Rust port of Mermaid 12.4.1 compiled to WebAssembly, draws an SVG. [resvg](https://github.com/linebender/resvg), also WebAssembly, turns it into pixels; a drawing failure there is an error the tool reports, not a crash of Pi. A diagram is drawn once at a few zoom levels (at most four times its fitted size, within 24 megapixels) and each pan or zoom step crops from those, so interaction does not redraw the diagram. Text uses one font file read from disk (resvg has no system font access).

## Requirements and costs

Install the suite as usual; the two WebAssembly dependencies come with it. With no usable font the tool says `no font found for diagram text; set PI_MERMAID_FONT to a .ttf file`. Merman is experimental software: an unusual diagram may fail to parse where Mermaid itself would draw it.

## PiFi and remote clients

The tool result is a text line and a PNG, which generic presentation shows. The live view is terminal-only; PiFi clients see the picture from the tool result.

## Interactions

Diagram fences in assistant prose are not affected: [pi-markdown-extras](/plugins/pi-markdown-extras/) still renders them as box-drawing art. pi-marimo's live charts and this component each carry a copy of the painter with its own markers and image ids, so both draw on one terminal. [pi-tool-gate](/plugins/pi-tool-gate/) allows `show_mermaid` by default because it only renders.

[GitHub source](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-mermaid)
