import type { BrowserClient } from "../client";
import type { CdpError } from "../cdp/errors";
import { type Result, ok } from "./result";
import { neverActivate } from "./activation";

// A tool declares that it needs the tab on screen, measured against Chrome rather than assumed:
//   "rendered"  its trusted pointer input only lands on a tab Chrome is painting. On a hidden tab a
//               mouse move or wheel never answers, and a scroll gesture reports success having scrolled nothing.
//   "raises"    it presses a mouse button, which also needs a painted tab; Chrome raises its window
//               itself when the press arrives.
// A tool that declares neither works on a background tab: script, the accessibility tree, navigation
// and key events all do.
export type ToolForeground = "rendered" | "raises";

const VISIBILITY_PROBE_MS = 2_000;

// undefined when the page did not say (a dialog is open, the tab is gone).
export const tabIsHidden = async (client: BrowserClient): Promise<boolean | undefined> => {
  const r = await client.evaluateJs("document.visibilityState", undefined, { timeoutMs: VISIBILITY_PROBE_MS });
  if (!r.success || typeof r.data !== "string") return undefined;
  return r.data === "hidden";
};

// Fork semantics. Background mode on (the default): nothing is brought forward, ever; agent tabs are hidden tabs
// in the user's window, and clicks, key presses and captures are sent to them as they are (measured on Chrome 157:
// none of these raises Chrome), while browser_scroll scrolls a hidden tab from inside the page. Background mode
// off is the escape hatch for a page that misbehaves while hidden: a tool that needs the tab painted brings a
// hidden tab forward first, which takes focus. A visible tab is left alone; one that cannot say is treated as hidden.
export const showTabIfHidden = async (client: BrowserClient): Promise<Result<void, CdpError>> => {
  if (neverActivate()) return ok(undefined);
  if ((await tabIsHidden(client)) === false) return ok(undefined);
  const front = await client.session().call("Page.bringToFront", {});
  return front.success ? ok(undefined) : front;
};
