// Borrowed-tab approval mode: by default ("ask"), borrowing an existing unowned user tab prompts in Pi's
// TUI. Setting `/browser-borrow auto` (saved in src/profile/store.ts) or PI_BROWSER_AUTO_APPROVE_BORROW=1
// trusts local sessions (including headless subagents and pbh) to borrow non-privileged tabs without a prompt.
let enabled = false;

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
