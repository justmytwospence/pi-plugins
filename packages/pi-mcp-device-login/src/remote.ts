/**
 * The sign-in's PiFi side: the server choice and, per server, a dialog that offers only Cancel.
 * The verification link and code are never part of a dialog. PiFi reads them through
 * `getDevicePrompt` while its control is on screen, and only this plugin's polling signs in.
 */
import type { Present, PresentDialog } from "./pifi-present.ts";

export interface DevicePrompt {
  verificationUri: string;
  userCode: string;
  expiresAt: string;
}

const title = (text: string) => (text.length > 160 ? `${text.slice(0, 159)}…` : text);

/**
 * What PiFi may show for a pending code, or undefined when it must stay in the terminal: the link
 * has to be a bounded HTTPS URL without credentials on the authorization server's own domain.
 */
export function devicePrompt(
  code: { userCode: string; verificationUri: string; verificationUriComplete?: string },
  issuer: string,
  expiresAt: number,
): DevicePrompt | undefined {
  const verificationUri = code.verificationUriComplete ?? code.verificationUri;
  if (verificationUri.length > 2048 || !code.userCode || code.userCode.length > 128 || !Number.isFinite(expiresAt)) return;
  try {
    const link = new URL(verificationUri);
    const provider = new URL(issuer).hostname;
    if (link.protocol !== "https:" || link.username || link.password) return;
    const host = link.hostname;
    if (host !== provider && !host.endsWith(`.${provider}`) && !(host.includes(".") && provider.endsWith(`.${host}`))) return;
  } catch {
    return;
  }
  return { verificationUri, userCode: code.userCode, expiresAt: new Date(expiresAt).toISOString() };
}

/** One pending sign-in as a client sees it. */
export interface SignInOffer {
  /** The code arrived: readable on demand, or terminal-only when it may not be shown. */
  ready(prompt: DevicePrompt | undefined): void;
  retire(by: "pi" | "terminal"): void;
}

/**
 * Declares one sign-in and offers its cancellation until retired. Called before the terminal
 * screen opens, so before the server has sent a code; until then there is nothing to read.
 */
export function offerSignIn(present: Present, name: string, cancel: () => void): SignInOffer {
  let prompt: DevicePrompt | undefined;
  let offer = new AbortController();
  const show = (text: string, devicePrompt: boolean) => {
    const { signal } = offer;
    const dialog: PresentDialog = {
      version: 1,
      title: title(text),
      kind: "question",
      display: "dock",
      ...(devicePrompt ? { devicePrompt: true as const } : {}),
      presentation: { t: "actions", actions: [{ id: "cancel", label: "Cancel sign-in", tone: "danger" }] },
    };
    const read = () => (signal.aborted || !prompt || Date.now() >= Date.parse(prompt.expiresAt) ? null : { ...prompt });
    void present(dialog, { signal, getDevicePrompt: read }).then((answer) => {
      if (signal.aborted) return;
      if (answer.kind === "cancel" || (answer.kind === "action" && answer.actionId === "cancel")) cancel();
    }, () => { /* the terminal screen stays in charge */ });
  };
  show(`Sign in to ${name}`, true);
  return {
    ready(next) {
      if (offer.signal.aborted) return;
      prompt = next;
      if (next) return;
      // The link may not be shown remotely: say where to finish, keeping Cancel.
      offer.abort("pi");
      offer = new AbortController();
      show(`Sign in to ${name} from the terminal`, false);
    },
    retire(by) {
      offer.abort(by);
    },
  };
}

/** The server menu as one choice; resolves to the chosen value, or undefined when cancelled. */
export async function pickServerRemotely(
  present: Present,
  items: readonly { value: string; label: string; description?: string }[],
  signal: AbortSignal,
): Promise<string | undefined> {
  const answer = await present({
    version: 1,
    title: "MCP device sign-in",
    kind: "question",
    display: "dock",
    presentation: {
      t: "form",
      formId: "mcp-server",
      submitLabel: "Sign in",
      fields: [{
        kind: "select",
        name: "server",
        label: "Server",
        options: items.map((item, index) => ({
          value: String(index),
          label: item.description ? `${item.label} (${item.description})` : item.label,
        })),
      }],
    },
  }, { signal });
  if (answer.kind !== "form") return;
  const index = answer.values.server;
  return typeof index === "string" && /^\d+$/.test(index) ? items[Number(index)]?.value : undefined;
}
