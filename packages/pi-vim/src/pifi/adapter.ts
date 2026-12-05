/**
 * PiFi adapter for @justmytwospence/pi-vim. Self-contained: the host loads this file with Node's
 * native type stripping, so it uses erasable TypeScript only and imports nothing but the types of
 * its contract copy (`contract.ts`, erased on load).
 *
 * pi-vim edits the prompt of Pi's terminal with Vim motions. Contract `adapter.ui.v6` lets the
 * session say so: PiFi's prompt box then edits the same way when the device's Vim editing setting
 * is Follow Pi. Older hosts and clients simply never see the contribution.
 */

import type { AdapterContext as HostContext, AdapterFeature } from "./contract.ts";

export type AdapterContext = Pick<HostContext, "features"> & Partial<Pick<HostContext, "setContribution">>;

const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;

export const EDITOR_ID = "vim-editor";

export function renderEditor(ctx: AdapterContext): void {
  if (!ctx.setContribution || !supports(ctx, "adapter.ui.v6") || !supports(ctx, "ui.nodes.v2")) return;
  ctx.setContribution(EDITOR_ID, {
    placement: "composer.editor",
    title: "Vim editing",
    node: { t: "text", text: "This session's Pi edits its prompt with pi-vim." },
    mobileFallback: "Vim editing (pi-vim)",
    editor: { mode: "vim" },
  });
}

export default {
  onRestore: renderEditor,
};
