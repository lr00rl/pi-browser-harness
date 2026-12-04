import { Type } from "typebox";
import { type Result, err, ok } from "../util/result";
import { defineBrowserTool, type ToolErr, type ToolOk } from "../util/tool";
import type { BrowserClient } from "../client";
import { safeJs } from "../util/js-template";
import { reconcileOwnership } from "../cdp/ownership";
import { GROUP_COLOR, HANDOFF_COLOR, taskGroupTitle, updateSessionGroup } from "../cdp/tab-group";
import { cdpCallBrowser, evalJs, fromClient } from "./cdp-call";
import { resolveControlledTargetId, resolveOwnedTargetId } from "./tab-resolve";

const BORROW_APPROVAL_TIMEOUT_MS = 60_000;
const BORROW_BLOCKED_SCHEMES = [
  "about:",
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "devtools:",
  "view-source:",
];

const isBorrowableUrl = (url: string): boolean => {
  const normalized = url.trim().toLowerCase();
  return normalized === "about:blank" || !BORROW_BLOCKED_SCHEMES.some((scheme) => normalized.startsWith(scheme));
};

const confirmationText = (title: string, url: string): string =>
  `URL: ${url}\nTitle (page-controlled): ${title.replace(/\s+/g, " ").trim().slice(0, 120)}\n\n` +
  "Pi will be able to read and modify this tab for the current session, but it will not close it.";

const ListTabsArgs = Type.Object({
  includeInternal: Type.Optional(Type.Boolean({ default: true, description: "Include chrome:// pages" })),
  scope: Type.Optional(
    Type.Union([Type.Literal("owned"), Type.Literal("all")], {
      default: "owned",
      description: "'owned' (default) shows only tabs this harness session opened; 'all' shows every tab in the browser.",
    }),
  ),
});

export const listTabsTool = defineBrowserTool({
  name: "browser_list_tabs",
  label: "Browser List Tabs",
  description: "List browser tabs. Defaults to tabs this harness session opened (scope:'owned'). Pass scope:'all' to see the user's other tabs too.",
  promptSnippet: "List browser tabs",
  promptGuidelines: [
    "Each tab shows its full 32-char hex targetId — use the exact value with browser_switch_tab.",
  ],
  parameters: ListTabsArgs,
  concurrency: "parallel",
  async handler(args, { client }): Promise<Result<ToolOk, ToolErr>> {
    const r = fromClient(await client.listTabs(args.includeInternal ?? true), "Target.getTargets");
    if (!r.success) return r;
    const scope = args.scope ?? "owned";
    const filtered = scope === "owned" ? r.data.filter((t) => t.owned) : r.data;
    const lines = filtered.map((t, i) => {
      const flag = t.owned ? "★" : " ";
      return `  ${flag} [${i}] ${t.targetId} ${t.url}\n      ${t.title}`;
    });
    const header = scope === "owned"
      ? `Owned tabs (${filtered.length}):`
      : `All tabs (${filtered.length}, ★ = owned by this session):`;
    return ok({
      text: `${header}\n${lines.join("\n")}`,
      details: { tabs: filtered, scope },
    });
  },
});

export const currentTabTool = defineBrowserTool({
  name: "browser_current_tab",
  label: "Browser Current Tab",
  description: "Get info about the currently attached tab.",
  promptSnippet: "Get current tab info",
  promptGuidelines: ["Returns targetId, url, title, and whether the tab is owned by this harness session."],
  parameters: Type.Object({}),
  concurrency: "parallel",
  async handler(_a, { client }): Promise<Result<ToolOk, ToolErr>> {
    const cur = client.current();
    if (!cur) return err({ kind: "invalid_state", message: "No tab attached." });
    const ti = await cdpCallBrowser(client, "Target.getTargetInfo", { targetId: cur.targetId });
    if (!ti.success) return ti;
    const info = ti.data.targetInfo;
    const owned = client.owns(info.targetId);
    return ok({
      text: `Current tab${owned ? " (owned)" : " (NOT owned by this session)"}:\n  ${info.targetId}\n  ${info.url}\n  ${info.title}`,
      details: { targetId: info.targetId, url: info.url, title: info.title, owned },
    });
  },
});

const SwitchTabArgs = Type.Object({
  targetId: Type.String({ description: "Target ID from browser_list_tabs" }),
  allowUnowned: Type.Optional(
    Type.Boolean({
      default: false,
      description: "Request access to an existing user tab. Requires explicit user approval.",
    }),
  ),
});

export const switchTabTool = defineBrowserTool({
  name: "browser_switch_tab",
  label: "Browser Switch Tab",
  description: "Switch to an owned tab, or explicitly borrow an existing tab after user approval.",
  promptSnippet: "Switch tabs",
  promptGuidelines: [
    "Get a targetId via browser_list_tabs first.",
    "Owned tabs accept an exact targetId or a unique prefix (>=8 hex characters).",
    "To control an existing user tab, pass its exact targetId with allowUnowned:true.",
    "Borrowed tabs are never added to ownership and must not be closed by the harness.",
  ],
  parameters: SwitchTabArgs,
  concurrency: "serialized",
  async handler(args, { client, extensionCtx, signal }): Promise<Result<ToolOk, ToolErr>> {
    let resolved: string;
    let borrowed = false;
    const owned = resolveOwnedTargetId(client, args.targetId);

    if (owned.success) {
      resolved = owned.data;
    } else if (args.allowUnowned === true) {
      const tabs = fromClient(await client.listTabs(true), "Target.getTargets");
      if (!tabs.success) return tabs;
      const tab = tabs.data.find((candidate) => candidate.targetId === args.targetId);
      if (!tab) {
        return err({
          kind: "invalid_args",
          message: "Target tab not found. List tabs again and use its full targetId.",
          details: { targetId: args.targetId },
        });
      }
      if (!isBorrowableUrl(tab.url)) {
        return err({
          kind: "invalid_state",
          message: `Refusing to borrow a privileged Chrome page: ${tab.url}`,
          details: { targetId: args.targetId, url: tab.url },
        });
      }
      if (!extensionCtx.hasUI) {
        return err({
          kind: "invalid_state",
          message: "Borrowing an existing tab requires interactive user approval.",
          details: { targetId: args.targetId },
        });
      }
      if (signal?.aborted) {
        return err({
          kind: "invalid_state",
          message: "Borrowing the tab was aborted before approval.",
          details: { targetId: args.targetId },
        });
      }
      const approved = await extensionCtx.ui.confirm(
        "Allow control of existing Chrome tab?",
        confirmationText(tab.title, tab.url),
        { timeout: BORROW_APPROVAL_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) },
      );
      if (!approved) {
        return err({
          kind: "invalid_state",
          message: "User declined access to this tab.",
          details: { targetId: args.targetId },
        });
      }
      if (signal?.aborted) {
        return err({
          kind: "invalid_state",
          message: "Borrowing the tab was aborted after approval.",
          details: { targetId: args.targetId },
        });
      }
      resolved = tab.targetId;
      borrowed = true;
    } else {
      return owned;
    }

    const r = fromClient(await client.switchTab(resolved), "Target.attachToTarget");
    if (!r.success) return r;
    if (borrowed) client.ownership().borrow(resolved);
    const note = resolved === args.targetId ? "" : ` (resolved from prefix "${args.targetId}")`;
    const reason = client.ownership().handoffReason(resolved);
    const handed = reason === undefined ? "" : `\nThis tab is handed to the user (${reason}): reading works, page actions are refused until browser_takeover.`;
    return ok({
      text: `Switched to ${resolved}${note}${borrowed ? " (borrowed; not owned)" : ""}${handed}`,
      details: { targetId: resolved },
    });
  },
});

const NewTabArgs = Type.Object({
  url: Type.Optional(Type.String({ description: "Optional URL to navigate to" })),
  task: Type.Optional(Type.String({
    description: "A short name for the task (2-4 words). With tab groups on, the session's group is titled with it so the user can tell what the tabs are for.",
  })),
});

export const newTabTool = defineBrowserTool({
  name: "browser_new_tab",
  label: "Browser New Tab",
  description:
    "Open a new agent tab (a background tab in the user's window, or in the harness's own window) and make it the current tab. Optionally navigate to a URL and name the task.",
  promptSnippet: "Open a new tab",
  promptGuidelines: ["Pass `task` with the first tab of a task, so the user can see what the session's tabs are for."],
  parameters: NewTabArgs,
  concurrency: "serialized",
  async handler(args, { client }): Promise<Result<ToolOk, ToolErr>> {
    if (args.task !== undefined && args.task.trim() !== "") {
      const title = taskGroupTitle(args.task, client.tabGroupTitle());
      // An existing group is renamed in place; before the first grouped tab, the next one is opened under the name.
      if (!(await updateSessionGroup(client, { title }))) client.setTabGroupTitle(title);
    }
    const r = fromClient(await client.newTab(args.url), "Target.createTarget");
    if (!r.success) return r;
    return ok({
      text: `New tab: ${r.data}${args.url ? ` (${args.url})` : ""}`,
      details: args.url !== undefined
        ? { targetId: r.data, url: args.url }
        : { targetId: r.data },
    });
  },
});

const CloseTabArgs = Type.Object({
  targetId: Type.String({ description: "Target ID from browser_list_tabs" }),
});

export const closeTabTool = defineBrowserTool({
  name: "browser_close_tab",
  label: "Browser Close Tab",
  description: "Close a tab the harness owns. Refuses tabs not opened by this session.",
  promptSnippet: "Close an owned tab",
  promptGuidelines: [
    "Same targetId rules as browser_switch_tab: exact id or a unique prefix (>=8 hex) of an owned tab.",
  ],
  parameters: CloseTabArgs,
  concurrency: "serialized",
  async handler(args, { client }): Promise<Result<ToolOk, ToolErr>> {
    const target = resolveOwnedTargetId(client, args.targetId);
    if (!target.success) return target;
    const resolved = target.data;
    const reason = client.ownership().handoffReason(resolved);
    if (reason !== undefined) {
      return err({
        kind: "invalid_state",
        message: `Tab ${resolved} is handed to the user (${reason}). Wait until the user says they are done, then browser_takeover before closing it.`,
        details: { targetId: resolved },
      });
    }
    const r = fromClient(await client.closeTab(resolved), "Target.closeTarget");
    if (!r.success) return r;
    return ok({ text: `Closed tab ${resolved}`, details: { targetId: resolved } });
  },
});

// The title prefixes the harness puts on tabs it owns (see client.switchTab): working, and waiting for the user.
const OWNED_MARK = "\u{1F7E2} ";
const HANDOFF_MARK = "\u{1F7E1} ";

// Swaps an owned tab's title prefix. Best effort: a page may rewrite its title at any time. Borrowed tabs belong to the
// user and are never touched.
const markTitle = async (client: BrowserClient, targetId: string, mark: string | null): Promise<void> => {
  if (!client.owns(targetId)) return;
  const expression = safeJs`(function (marks, mark) {
    var t = document.title;
    for (var i = 0; i < marks.length; i++) if (t.indexOf(marks[i]) === 0) t = t.slice(marks[i].length);
    document.title = (mark || "") + t;
  })(${[OWNED_MARK, HANDOFF_MARK]}, ${mark})`;
  await client.withTab(targetId, () => evalJs(client, expression));
};

const describeTab = (
  infos: ReadonlyArray<{ readonly targetId: string; readonly url: string; readonly title: string }>,
  id: string,
): string => {
  const info = infos.find((t) => t.targetId === id);
  return info === undefined ? id.slice(0, 8) : `${id.slice(0, 8)} ${info.url} "${info.title.replace(/\s+/g, " ").trim().slice(0, 80)}"`;
};

// The tab a handoff or takeover names, or the current one.
const targetOrCurrent = (client: BrowserClient, tab: string | undefined): Result<string, ToolErr> => {
  if (tab !== undefined) return resolveControlledTargetId(client, tab);
  const cur = client.current();
  if (!cur) return err({ kind: "invalid_state", message: "No tab attached." });
  if (!client.owns(cur.targetId) && !client.ownership().isBorrowed(cur.targetId)) {
    return err({ kind: "invalid_state", message: `The current tab ${cur.targetId} is not one this session controls.` });
  }
  return ok(cur.targetId);
};

const KeepEntry = Type.Object({
  tab: Type.String({ description: "An owned tab's id or unique 8+ hex prefix, or a borrowed tab's exact id." }),
  as: Type.Union([Type.Literal("deliverable"), Type.Literal("handoff")], {
    description:
      "'deliverable': the page is itself the result (a created document, a filled cart, a submitted form, a page the user asked to see); it leaves this session and is never closed by it. 'handoff': the task is unfinished and the user continues from this page; it is handed to the user like browser_handoff and stays in this session, so a later reply takes it back with browser_takeover.",
  }),
});

const FinishArgs = Type.Object({
  keep: Type.Optional(Type.Array(KeepEntry, {
    description: "Tabs to leave open for the user. Every other tab this session opened is closed. Default: none.",
  })),
});

export const finishTool = defineBrowserTool({
  name: "browser_finish",
  label: "Browser Finish",
  description:
    "End this reply's browser work: close every tab this session opened except those listed in `keep`, and release borrowed tabs. Deliverables and released borrowed tabs stay open and leave this session. Handed-off tabs stay open and stay in this session, waiting for browser_takeover.",
  promptSnippet: "Close this session's tabs when a task is done, keeping only result pages or pages the user continues from",
  promptGuidelines: [
    "Call browser_finish once, as the last browser call of every reply that used the browser, after the result is confirmed. Do not call browser tools after it in the same reply.",
    "Keep nothing by default. Search results, sources, intermediate, error and login pages are closed once you have what you need, even if they helped answer.",
    "A tab handed to the user with browser_handoff is always left open and stays in this session, kept or not; take it back with browser_takeover once the user says they are done.",
  ],
  parameters: FinishArgs,
  concurrency: "serialized",
  ensureAlive: "connection",
  async handler(args, { client }): Promise<Result<ToolOk, ToolErr>> {
    const ownership = client.ownership();
    const keep = new Map<string, "deliverable" | "handoff">();
    // Every id is checked before anything is closed, so a typo closes nothing.
    for (const entry of args.keep ?? []) {
      const resolved = resolveControlledTargetId(client, entry.tab);
      if (!resolved.success) return resolved;
      keep.set(resolved.data, entry.as);
    }
    for (const [id, as] of keep) {
      if (as === "handoff" && ownership.handoffReason(id) === undefined) ownership.handOff(id, "continue from this page");
    }
    const listed = await cdpCallBrowser(client, "Target.getTargets");
    const infos = listed.success ? listed.data.targetInfos : [];
    // Finish only connects, so the attach-time cleanup has not run: tabs restored from a saved session that the user
    // or Chrome closed since are dropped here, or they would sit in "could not close" or "waiting" forever.
    if (listed.success) {
      const live = new Set(infos.map((t) => t.targetId));
      reconcileOwnership(ownership, live);
      for (const id of ownership.borrowedList()) if (!live.has(id)) ownership.remove(id);
    }
    // A handed-off tab wins over any keep entry: the user is still working in it.
    const handedOff = new Set(ownership.handoffList());
    const closed: string[] = [];
    const notClosed: string[] = [];
    for (const id of ownership.list()) {
      if (keep.has(id) || handedOff.has(id)) continue;
      const r = await client.closeTab(id);
      if (r.success) closed.push(id);
      else notClosed.push(`${describeTab(infos, id)}: ${r.error.message}`);
    }
    const leftOpen: string[] = [];
    for (const id of [...keep.keys(), ...ownership.borrowedList().filter((b) => !keep.has(b))]) {
      if (handedOff.has(id)) continue;
      await markTitle(client, id, null);
      const sid = client.session().sessionFor(id);
      if (sid !== undefined) await client.session().detach(sid);
      ownership.remove(id);
      leftOpen.push(`  ${describeTab(infos, id)} (${keep.get(id) === "deliverable" ? "result" : "borrowed, released"})`);
    }
    const waiting: string[] = [];
    for (const id of handedOff) {
      await markTitle(client, id, HANDOFF_MARK);
      // The user works in the tab now; a later call re-attaches on its own.
      const sid = client.session().sessionFor(id);
      if (sid !== undefined) await client.session().detach(sid);
      waiting.push(`  ${describeTab(infos, id)} (${ownership.handoffReason(id) ?? "waiting for the user"})`);
    }
    if (ownership.list().length === 0) {
      ownership.setHarnessWindow(undefined);
      ownership.setHarnessWindowId(undefined);
    }
    await updateSessionGroup(client, { color: handedOff.size === 0 ? GROUP_COLOR : HANDOFF_COLOR });
    const lines = [`Finished: closed ${closed.length} tab${closed.length === 1 ? "" : "s"}.`];
    if (leftOpen.length > 0) lines.push("Left open for the user (no longer controlled by this session):", ...leftOpen);
    if (waiting.length > 0) {
      lines.push("Handed to the user, still in this session (take back with browser_takeover once they say they are done):", ...waiting);
    }
    if (notClosed.length > 0) lines.push("Could not close (still owned; finish again once they load):", ...notClosed.map((l) => `  ${l}`));
    return ok({
      text: lines.join("\n"),
      details: { closed, kept: [...keep.entries()].map(([id, as]) => ({ id, as })), handedOff: [...handedOff], notClosed: notClosed.length },
    });
  },
});

const HandoffArgs = Type.Object({
  reason: Type.String({ description: "What the user has to do in the tab, in one short sentence (e.g. 'sign in to GitHub', 'solve the CAPTCHA')." }),
  tab: Type.Optional(Type.String({ description: "The tab to hand over: an owned tab's id or 8+ hex prefix, or a borrowed tab's exact id. Default: the current tab." })),
});

export const handoffTool = defineBrowserTool({
  name: "browser_handoff",
  label: "Browser Handoff",
  description:
    "Hand a tab to the user for a step only they can do (a login without credentials they gave you, a CAPTCHA, 2FA, a permission prompt, a decision). Tools that change that page are refused until browser_takeover; reading it still works. The tab stays open at session shutdown.",
  promptSnippet: "Hand a tab to the user for a login, CAPTCHA, 2FA or decision, then stop",
  promptGuidelines: [
    "After browser_handoff, end your turn: tell the user which tab (its title) and exactly what to do. Never guess credentials or work around the step.",
    "When the user says they are done, call browser_takeover, then re-snapshot before acting.",
  ],
  parameters: HandoffArgs,
  concurrency: "serialized",
  async handler(args, { client }): Promise<Result<ToolOk, ToolErr>> {
    const target = targetOrCurrent(client, args.tab);
    if (!target.success) return target;
    const id = target.data;
    client.ownership().handOff(id, args.reason);
    await markTitle(client, id, HANDOFF_MARK);
    await updateSessionGroup(client, { color: HANDOFF_COLOR });
    const info = await cdpCallBrowser(client, "Target.getTargetInfo", { targetId: id });
    const where = info.success ? ` (${info.data.targetInfo.url}, titled "${info.data.targetInfo.title}")` : "";
    return ok({
      text:
        `Handed tab ${id}${where} to the user: ${args.reason}.\n` +
        "Stop now. Tell the user which tab and what to do, and wait until they say it is done; then call browser_takeover. " +
        "Tools that change this page are refused until then.",
      details: { targetId: id, reason: args.reason },
    });
  },
});

const TakeoverArgs = Type.Object({
  tab: Type.Optional(Type.String({ description: "The handed-over tab to take back. Default: the only handed-over tab, else the current tab." })),
});

export const takeoverTool = defineBrowserTool({
  name: "browser_takeover",
  label: "Browser Takeover",
  description: "Take back a tab handed to the user with browser_handoff, once the user says they are done.",
  promptSnippet: "Take back a tab after the user finished a handed-over step",
  promptGuidelines: ["Only after the user says the handed-over step is done. Re-snapshot first: the page has changed."],
  parameters: TakeoverArgs,
  concurrency: "serialized",
  async handler(args, { client }): Promise<Result<ToolOk, ToolErr>> {
    const ownership = client.ownership();
    const waiting = ownership.handoffList();
    let id: string;
    if (args.tab !== undefined) {
      const resolved = resolveControlledTargetId(client, args.tab);
      if (!resolved.success) return resolved;
      id = resolved.data;
    } else if (waiting.length === 1 && waiting[0] !== undefined) {
      id = waiting[0];
    } else {
      const cur = client.current()?.targetId;
      if (cur === undefined || ownership.handoffReason(cur) === undefined) {
        return err({
          kind: "invalid_args",
          message: waiting.length === 0
            ? "No tab is handed to the user."
            : `Several tabs are handed to the user; name one with tab: ${waiting.join(", ")}`,
        });
      }
      id = cur;
    }
    if (ownership.handoffReason(id) === undefined) {
      return err({ kind: "invalid_state", message: `Tab ${id} is not handed to the user.` });
    }
    ownership.takeBack(id);
    await markTitle(client, id, OWNED_MARK);
    if (ownership.handoffList().length === 0) await updateSessionGroup(client, { color: GROUP_COLOR });
    return ok({
      text: `Took tab ${id} back from the user. Re-snapshot before acting: the page has changed.`,
      details: { targetId: id },
    });
  },
});
