// Borrowed-tab approval mode: in this fork it defaults to "auto" (true) so local Pi sessions, headless subagents,
// and pbh can borrow non-privileged user tabs without prompting (privileged pages stay blocked and borrowed tabs
// are never closed). `/browser-borrow ask` (saved in src/profile/store.ts) or PI_BROWSER_AUTO_APPROVE_BORROW=ask
// restores the interactive confirmation prompt.
let enabled = true;

export const setAutoApproveBorrow = (on: boolean): void => {
  enabled = on;
};

export const autoApproveBorrow = (env: NodeJS.ProcessEnv = process.env): boolean => {
  const raw = env["PI_BROWSER_AUTO_APPROVE_BORROW"]?.trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "auto" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "ask" || raw === "off") return false;
  return enabled;
};

export const BORROW_COMMAND = "browser-borrow";
