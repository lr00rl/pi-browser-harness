// A tool host for running tools outside pi (bin/pbh, the live end-to-end script): no UI, so anything that needs the
// user's approval (borrowing a tab, saving a recipe) fails closed, and notices go to stderr.
import type { ToolHost } from "./util/tool";

export const headlessHost = (cwd: string, sessionId: string): ToolHost => ({
  hasUI: false,
  cwd,
  ui: {
    notify: (message: string) => {
      process.stderr.write(`${message}\n`);
    },
    confirm: () => Promise.resolve(false),
    select: () => Promise.resolve(undefined),
  },
  sessionManager: { getSessionId: () => sessionId },
});
