/**
 * The running handoff's PiFi side: one dialog that can only stop it. Neither the command nor
 * anything typed into it is ever part of the dialog; the program itself stays in the terminal.
 */
import type { Present } from "./pifi-present.ts";

/** Offers to stop one handoff until the returned function retires the offer. */
export function offerStop(present: Present, stop: () => void): (by: "pi" | "terminal") => void {
  const offer = new AbortController();
  const { signal } = offer;
  void present({
    version: 1,
    title: "Interactive command running in the terminal",
    kind: "question",
    display: "dock",
    presentation: { t: "actions", actions: [{ id: "stop", label: "Stop command", tone: "danger" }] },
  }, { signal }).then((answer) => {
    if (signal.aborted) return;
    if (answer.kind === "cancel" || (answer.kind === "action" && answer.actionId === "stop")) stop();
  }, () => { /* the terminal panel stays in charge */ });
  return (by) => offer.abort(by);
}
