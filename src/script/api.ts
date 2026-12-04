// The `browser` and `page` handles a browser_run_script script (and a bin/pbh script) gets. Every method is a call to
// a registered tool through BrowserTool.invoke, so a script gets exactly the tools' behaviour: the same lanes, `tab`
// scoping, ownership checks, borrow approval, handoff gate and receipts. Nothing here talks to CDP itself except
// `evaluate`, which runs page JavaScript the way browser_execute_js does but hands back the value instead of its text.
import type { BrowserClient } from "../client";
import { type InvokeContext, lookupBrowserTool, resolvePageCall } from "../util/tool";
import { isRecord } from "../util/guards";


// A function's source as an expression the page can call. Method shorthand (`{ f() {} }` gives "f() {}") is not an
// expression on its own, so it is read back out of an object literal.
const functionSource = (fn: (arg: unknown) => unknown): string => {
  const src = fn.toString();
  return /^(async\s+)?(function\b|\(|[A-Za-z_$][\w$]*\s*=>)/.test(src) ? `(${src})` : `(Object.values({ ${src} })[0])`;
};

export class ScriptToolError extends Error {
  constructor(readonly tool: string, readonly kind: string, message: string) {
    super(`${tool}: ${message}`);
    this.name = "ScriptToolError";
  }
}

export type ToolReply = { readonly text: string; readonly details?: unknown };

type Target = string | { readonly x: number; readonly y: number };

// "e12" is a snapshot ref; any other string is a CSS selector.
const REF = /^e\d+$/;
const elementArgs = (target: string | undefined): Record<string, string> =>
  target === undefined ? {} : REF.test(target) ? { ref: target } : { selector: target };

export type ScriptPage = {
  // The tab this handle is bound to, or undefined for "whatever tab is current when a method runs".
  readonly tab: string | undefined;
  snapshot(opts?: Record<string, unknown>): Promise<string>;
  click(target: Target, opts?: { readonly button?: "left" | "right" | "middle"; readonly count?: number }): Promise<string>;
  type(target: string | undefined, text: string, opts?: { readonly clear?: boolean }): Promise<string>;
  fill(target: string, value: string): Promise<string>;
  select(target: string, option: { readonly value?: string; readonly label?: string; readonly index?: number }): Promise<string>;
  check(ref: string, checked?: boolean): Promise<string>;
  press(key: string, modifiers?: ReadonlyArray<string>): Promise<string>;
  goto(url: string): Promise<string>;
  back(): Promise<string>;
  forward(): Promise<string>;
  reload(): Promise<string>;
  waitFor(opts: { readonly selector?: string; readonly text?: string; readonly gone?: boolean; readonly timeout?: number }): Promise<string>;
  waitForLoad(timeoutSeconds?: number): Promise<string>;
  scroll(opts: Record<string, unknown>): Promise<string>;
  screenshot(opts?: Record<string, unknown>): Promise<string>;
  readPage(opts?: Record<string, unknown>): Promise<string>;
  evaluate(fn: string | ((arg: unknown) => unknown), arg?: unknown): Promise<unknown>;
  call(tool: string, args?: Record<string, unknown>): Promise<ToolReply>;
};

export type ScriptBrowser = {
  tabs(): Promise<ReadonlyArray<{ readonly id: string; readonly url: string; readonly title: string; readonly owned: boolean; readonly handoff?: string }>>;
  newTab(url?: string): Promise<ScriptPage>;
  page(tab?: string): ScriptPage;
  finish(keep?: ReadonlyArray<{ readonly tab: string; readonly as: "deliverable" | "handoff" }>): Promise<string>;
  call(tool: string, args?: Record<string, unknown>): Promise<ToolReply>;
};

export type ScriptApi = { readonly browser: ScriptBrowser; readonly page: ScriptPage };

export const createScriptApi = (client: BrowserClient, ctx: InvokeContext): ScriptApi => {
  const call = async (tool: string, args: Record<string, unknown> = {}): Promise<ToolReply> => {
    if (tool === "browser_run_script") throw new ScriptToolError(tool, "invalid_args", "a script cannot start another script");
    const found = lookupBrowserTool(tool);
    if (found === undefined) throw new ScriptToolError(tool, "invalid_args", "no such tool");
    const r = await found.invoke(client, args, ctx);
    if (!r.success) throw new ScriptToolError(tool, r.error.kind, r.error.message);
    return r.data.details === undefined ? { text: r.data.text } : { text: r.data.text, details: r.data.details };
  };

  const pageFor = (tab: string | undefined): ScriptPage => {
    const scoped = (args: Record<string, unknown>): Record<string, unknown> => (tab === undefined ? args : { ...args, tab });
    const text = async (tool: string, args: Record<string, unknown> = {}): Promise<string> => (await call(tool, scoped(args))).text;
    return {
      tab,
      snapshot: (opts = {}) => text("browser_snapshot", opts),
      click: (target, opts = {}) => {
        if (typeof target === "string" && !REF.test(target)) {
          return Promise.reject(new ScriptToolError("browser_click", "invalid_args", `click takes a snapshot ref (e12) or {x, y}, not "${target}"`));
        }
        return text("browser_click", { ...(typeof target === "string" ? { ref: target } : { x: target.x, y: target.y }), ...opts });
      },
      type: (target, value, opts = {}) => text("browser_type", { ...elementArgs(target), text: value, ...opts }),
      fill: (target, value) => text("browser_fill", { ...elementArgs(target), value }),
      select: (target, option) => text("browser_select_option", { ...elementArgs(target), ...option }),
      check: (ref, checked = true) => text("browser_set_checked", { ref, checked }),
      press: (key, modifiers) => text("browser_press_key", { key, ...(modifiers !== undefined ? { modifiers: [...modifiers] } : {}) }),
      goto: (url) => text("browser_navigate", { url }),
      back: () => text("browser_go_back"),
      forward: () => text("browser_go_forward"),
      reload: () => text("browser_reload"),
      waitFor: (opts) => text("browser_wait_for", { ...opts }),
      waitForLoad: (timeoutSeconds) => text("browser_wait_for_load", timeoutSeconds !== undefined ? { timeout: timeoutSeconds } : {}),
      scroll: (opts) => text("browser_scroll", opts),
      screenshot: async (opts = {}) => {
        const reply = await call("browser_screenshot", scoped(opts));
        const path = isRecord(reply.details) ? reply.details["path"] : undefined;
        return typeof path === "string" ? path : reply.text;
      },
      readPage: (opts = {}) => text("browser_read_page", opts),
      evaluate: async (fn, arg) => {
        const expression = typeof fn === "function" ? `${functionSource(fn)}(${arg === undefined ? "undefined" : JSON.stringify(arg)})` : fn;
        const target = resolvePageCall(client, tab, "write");
        if (!target.success) throw new ScriptToolError("evaluate", target.error.kind, target.error.message);
        const run = () => client.evaluateJs(expression, undefined, { timeoutMs: 30_000 });
        const r = target.data === undefined ? await run() : await client.withTab(target.data, run).then((s) => (s.success ? s.data : s));
        if (!r.success) throw new ScriptToolError("evaluate", r.error.kind, r.error.message);
        return r.data;
      },
      call: (tool, args = {}) => call(tool, scoped(args)),
    };
  };

  const browser: ScriptBrowser = {
    tabs: async () => {
      const listed = await client.listTabs(false);
      if (!listed.success) throw new ScriptToolError("tabs", listed.error.kind, listed.error.message);
      const ownership = client.ownership();
      return listed.data
        .filter((t) => client.owns(t.targetId) || ownership.isBorrowed(t.targetId))
        .map((t) => {
          const handoff = ownership.handoffReason(t.targetId);
          return { id: t.targetId, url: t.url, title: t.title, owned: client.owns(t.targetId), ...(handoff !== undefined ? { handoff } : {}) };
        });
    },
    newTab: async (url) => {
      const reply = await call("browser_new_tab", url !== undefined ? { url } : {});
      const id = isRecord(reply.details) ? reply.details["targetId"] : undefined;
      if (typeof id !== "string") throw new ScriptToolError("browser_new_tab", "internal", "the new tab's id was not reported");
      return pageFor(id);
    },
    page: (tab) => pageFor(tab),
    finish: async (keep = []) => (await call("browser_finish", { keep: keep.map((k) => ({ tab: k.tab, as: k.as })) })).text,
    call,
  };

  return { browser, page: pageFor(undefined) };
};
