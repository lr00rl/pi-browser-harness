import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { readBorrowMode, writeBorrowMode } from "./profile/store";
import { type Result } from "./util/result";
import { BORROW_COMMAND, setAutoApproveBorrow } from "./util/borrow-mode";

export type BorrowCommandDeps = {
  readonly readBorrowMode?: () => Promise<boolean>;
  readonly writeBorrowMode?: (auto: boolean) => Promise<Result<void, string>>;
};

const ASK_LABEL = "Ask: confirm in Pi before borrowing one of your existing tabs (default)";
const AUTO_LABEL = "Auto: let local agents and pbh borrow existing non-privileged tabs without prompting";

const ASK_NOTICE =
  "Borrow existing tabs: ask ✓\nBorrowing an existing Chrome tab (allowUnowned:true) requires interactive confirmation in Pi. Saved.";
const AUTO_NOTICE =
  "Borrow existing tabs: auto ✓\nLocal Pi sessions, subagents, and pbh can borrow existing non-privileged Chrome tabs without prompting. " +
  "Privileged Chrome pages stay blocked, borrowed tabs are never closed, and outbound side-effect confirmations still apply. Saved.";

const describe = (auto: boolean): string => (auto ? "auto" : "ask");

const parseArg = (args: string): boolean | undefined => {
  const word = args.trim().toLowerCase();
  if (word === "auto" || word === "on") return true;
  if (word === "ask" || word === "off") return false;
  return undefined;
};

// /browser-borrow           pick from a list
// /browser-borrow auto|ask  set it directly, which also works without a UI
export function registerBorrowCommand(pi: ExtensionAPI, deps: BorrowCommandDeps = {}): void {
  const read = deps.readBorrowMode ?? readBorrowMode;
  const write = deps.writeBorrowMode ?? writeBorrowMode;

  pi.registerCommand(BORROW_COMMAND, {
    description: "Control whether borrowing an existing Chrome tab prompts for confirmation (ask/auto)",
    handler: async (args, ctx) => {
      const current = await read();
      let wanted = parseArg(args);

      if (wanted === undefined && args.trim() !== "") {
        ctx.ui.notify(`Usage: /${BORROW_COMMAND} [auto|ask]. Borrow mode is ${describe(current)}.`, "warning");
        return;
      }
      if (wanted === undefined) {
        if (!ctx.hasUI) {
          ctx.ui.notify(`Borrow mode is ${describe(current)}. Run /${BORROW_COMMAND} auto or /${BORROW_COMMAND} ask to change it.`, "info");
          return;
        }
        const options = [`${current ? " " : "✓"} ${ASK_LABEL}`, `${current ? "✓" : " "} ${AUTO_LABEL}`];
        const answer = await ctx.ui.select("Borrow existing Chrome tabs", options);
        if (answer === undefined) {
          ctx.ui.notify(`Borrow mode unchanged (${describe(current)}).`, "info");
          return;
        }
        wanted = answer === options[1];
      }

      const saved = await write(wanted);
      if (!saved.success) {
        ctx.ui.notify(saved.error, "error");
        return;
      }
      setAutoApproveBorrow(wanted);
      ctx.ui.notify(wanted ? AUTO_NOTICE : ASK_NOTICE, "info");
    },
  });
}
