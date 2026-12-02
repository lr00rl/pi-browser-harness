// Background mode: the harness never brings the browser, one of its windows or one of its tabs to the
// front. In this fork it is ON by default, because agent tabs live as hidden background tabs in the
// user's own window. `/browser-background off` (saved in src/profile/store.ts) is the escape hatch: a
// tool that needs the page on screen may then bring a hidden tab forward (./foreground.ts). Held on the
// pi side only, where every activating call is made; the daemon never activates anything.
let enabled = true;

export const setNeverActivate = (on: boolean): void => {
  enabled = on;
};

export const neverActivate = (): boolean => enabled;

export const BACKGROUND_COMMAND = "browser-background";

// Spread into Target.createTarget params. Without `background`, Chrome focuses what it creates.
export const createInBackground = (): { readonly background?: true } => (neverActivate() ? { background: true } : {});
