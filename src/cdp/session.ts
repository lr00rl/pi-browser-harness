import { AsyncLocalStorage } from "node:async_hooks";
import { map, type Result, err, ok } from "../util/result";
import { isRecord } from "../util/guards";
import { type CdpError, cdpError } from "./errors";
import type { CdpEvent, DialogInfo, RefSignature } from "./types";
import { type OwnershipRegistry, reconcileOwnership } from "./ownership";
import type { CdpTransport } from "./types";
import { type CdpMethod, type ParamsOf, type ResultOf, decodeResult } from "./commands";

export type CallOpts = { readonly timeoutMs?: number };

// True when every key of P is optional (so `{}` is a valid P); false when at least one key is required.
type HasOnlyOptionalKeys<P> = Partial<P> extends P ? true : false;

// The trailing arguments of `call`/`callBrowser`: params may be omitted exactly when the method's params object has
// no required key, so `call("Page.enable")` compiles and `call("Page.navigate")` does not.
export type CallArgs<M extends CdpMethod> = HasOnlyOptionalKeys<ParamsOf<M>> extends true
  ? [params?: ParamsOf<M>, opts?: CallOpts]
  : [params: ParamsOf<M>, opts?: CallOpts];
import { decodeEvent } from "./events";
import { createNetworkBuffer, type DrainResult, type NetworkBuffer, type NetworkFilter } from "./network-buffer";
import { createConsoleBuffer, type ConsoleBuffer, type ConsoleDrainResult, type ConsoleFilter } from "./console-buffer";

type TabSession = {
  sessionId: string;
  readonly targetId: string;
  dialog: DialogInfo | null;
  pageInfoDirty: boolean;
  readonly networkBuffer: NetworkBuffer;
  readonly consoleBuffer: ConsoleBuffer;
  downloads: number;
  writes: number;
  refMap: ReadonlyMap<string, number>;
  refSig: ReadonlyMap<string, RefSignature>;
};

type PageTarget = { readonly targetId: string; readonly type: string; readonly openerId?: string };

const NAVIGATES: ReadonlySet<string> = new Set(["Page.navigate", "Page.reload", "Page.navigateToHistoryEntry"]);

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

const requestMethod = (params: unknown): string => {
  const request = isRecord(params) ? params["request"] : undefined;
  const method = isRecord(request) ? request["method"] : undefined;
  return typeof method === "string" ? method.toUpperCase() : "";
};

const ENABLED_DOMAINS: ReadonlyArray<string> = ["Page", "DOM", "Runtime", "Network", "Accessibility", "Log"];

const dialogType = (raw: string): DialogInfo["type"] =>
  raw === "confirm" || raw === "prompt" || raw === "beforeunload" ? raw : "alert";

export type CdpSession = {
  attachFirstPage(): Promise<Result<{ readonly targetId: string; readonly sessionId: string }, CdpError>>;
  // Raw attach: the returned session is NOT tracked (no domains enabled, no event routing). Pair it with `detach`.
  attach(targetId: string): Promise<Result<string, CdpError>>;
  detach(sessionId: string): Promise<Result<void, CdpError>>;
  // Detaches every tracked session and forgets them all.
  detachAll(): Promise<void>;
  // The tracked, domain-enabled session for a target, if this instance holds one.
  sessionFor(targetId: string): string | undefined;
  windowId(targetId: string): Promise<Result<number, CdpError>>;
  // `activate` selects the tab in its window (Target.activateTarget). It is false for tabs the harness only borrowed,
  // so attaching to one never changes which tab the user is looking at.
  switchTo(targetId: string, opts?: { readonly activate?: boolean }): Promise<Result<void, CdpError>>;
  current(): { readonly sessionId: string; readonly targetId: string } | null;
  // Runs `fn` with `targetId` standing in for the current tab: every page-level call, ref, dialog and buffer read made
  // inside it (and in whatever it awaits) goes to that tab, while the shared current tab stays where it was for other
  // callers. The tab is attached first, without selecting it, when this instance holds no session for it yet.
  withTarget<T>(targetId: string, fn: () => Promise<T>): Promise<Result<T, CdpError>>;
  // The current tab's pending JavaScript dialog, left in place (takeDialog consumes it).
  peekDialog(): DialogInfo | null;
  setRefMap(refMap: ReadonlyMap<string, number>, refSig: ReadonlyMap<string, RefSignature>): void;
  resolveRef(ref: string): number | undefined;
  refSignatures(): ReadonlyMap<string, RefSignature>;
  refMappings(): ReadonlyMap<string, number>;
  // Downloads Chrome has started from the current tab; compare before and after an action to see whether it began one.
  downloadCount(): number;
  // Requests the current tab has sent with a method that can change server state (anything but GET, HEAD, OPTIONS).
  writeRequestCount(): number;
  // Sends on the current page session. Params are required only when the method has a required key (see CallArgs).
  call<M extends CdpMethod>(method: M, ...args: CallArgs<M>): Promise<Result<ResultOf<M>, CdpError>>;
  // Sends on an explicit session id (a borrowed or background tab). Params always come first because the session id follows them.
  callOnTarget<M extends CdpMethod>(method: M, params: ParamsOf<M>, sessionId: string, opts?: CallOpts): Promise<Result<ResultOf<M>, CdpError>>;
  // Sends on the browser-level connection (no session id).
  callBrowser<M extends CdpMethod>(method: M, ...args: CallArgs<M>): Promise<Result<ResultOf<M>, CdpError>>;
  takeDialog(): DialogInfo | null;
  drainPageInfoInvalidations(): boolean;
  drainNetworkBuffer(filter: NetworkFilter): DrainResult;
  drainConsoleBuffer(filter: ConsoleFilter): ConsoleDrainResult;
};

// Injected so seeding goes through the target factory; attachFirstPage's own `Target.createTarget` would land in whichever profile has focus.
export type SeedTargetProvider = () => Promise<Result<string, CdpError>>;

export const createCdpSession = (
  transport: CdpTransport,
  ownership?: OwnershipRegistry,
  createSeedTarget?: SeedTargetProvider,
): CdpSession => {
  let sessionId: string | null = null;
  let targetId: string | null = null;

  const tabs = new Map<string, TabSession>();
  const sessionIdToTargetId = new Map<string, string>();

  let activeConsumer: Promise<void> = Promise.resolve();
  // The tab a withTarget call stands in for the current one, scoped to that call's async context.
  const scope = new AsyncLocalStorage<string>();
  const scopedTargetId = (): string | null => scope.getStore() ?? targetId;
  const scopedSessionId = (): string | null => {
    const scoped = scope.getStore();
    return scoped === undefined ? sessionId : tabs.get(scoped)?.sessionId ?? null;
  };

  const clearCurrent = (): void => {
    sessionId = null;
    targetId = null;
  };
  const setCurrent = (tid: string, sid: string): void => {
    sessionId = sid;
    targetId = tid;
  };

  const freshTab = (tid: string, sid: string, pageInfoDirty: boolean): TabSession => ({
    sessionId: sid,
    targetId: tid,
    dialog: null,
    pageInfoDirty,
    networkBuffer: createNetworkBuffer(),
    consoleBuffer: createConsoleBuffer(),
    downloads: 0,
    writes: 0,
    refMap: new Map(),
    refSig: new Map(),
  });

  // Binds a session to a target. An existing tab keeps its buffers, refs and dialog; only its session id changes.
  const bindSession = (tid: string, sid: string, pageInfoDirty: boolean): TabSession => {
    const existing = tabs.get(tid);
    if (existing) {
      sessionIdToTargetId.delete(existing.sessionId);
      existing.sessionId = sid;
      sessionIdToTargetId.set(sid, tid);
      return existing;
    }
    const tab = freshTab(tid, sid, pageInfoDirty);
    tabs.set(tid, tab);
    sessionIdToTargetId.set(sid, tid);
    return tab;
  };

  // A session is gone (detached by us, by Chrome, or with its target). Only the tab still bound to it is dropped, so a stale notice for a replaced session is harmless.
  const forgetSession = (sid: string): void => {
    const tid = sessionIdToTargetId.get(sid);
    sessionIdToTargetId.delete(sid);
    if (tid === undefined) return;
    const tab = tabs.get(tid);
    if (tab?.sessionId === sid) tabs.delete(tid);
    if (sessionId === sid) clearCurrent();
  };

  const forgetTarget = (tid: string): void => {
    const tab = tabs.get(tid);
    if (tab) {
      sessionIdToTargetId.delete(tab.sessionId);
      tabs.delete(tid);
    }
    if (targetId === tid) clearCurrent();
  };

  const resolveTab = (evSessionId?: string): TabSession | undefined => {
    const tid = evSessionId ? sessionIdToTargetId.get(evSessionId) : targetId;
    return tid ? tabs.get(tid) : undefined;
  };

  const handleEvent = (ev: CdpEvent): void => {
    // Lifecycle notices about a session we no longer track are exactly the ones that must still be handled.
    const lifecycle = ev.method === "Target.targetDestroyed" || ev.method === "Target.detachedFromTarget";
    if (!lifecycle && ev.sessionId && !sessionIdToTargetId.has(ev.sessionId)) return;
    switch (ev.method) {
      case "Page.javascriptDialogOpening": {
        const tab = resolveTab(ev.sessionId);
        if (!tab) break;
        const decoded = decodeEvent(ev.method, ev.params);
        tab.dialog = decoded.success
          ? {
              type: dialogType(decoded.data.type),
              message: decoded.data.message,
              ...(decoded.data.defaultPrompt !== undefined
                ? { defaultPrompt: decoded.data.defaultPrompt }
                : {}),
            }
          : { type: "alert", message: "" };
        break;
      }
      // Chrome is the authority on whether a dialog is still blocking the page: handled, navigated away or dismissed by the user, it is gone.
      case "Page.javascriptDialogClosed": {
        const tab = resolveTab(ev.sessionId);
        if (tab) tab.dialog = null;
        break;
      }
      case "Page.frameNavigated":
      case "Page.loadEventFired": {
        const tab = resolveTab(ev.sessionId);
        if (tab) tab.pageInfoDirty = true;
        break;
      }
      case "Page.downloadWillBegin": {
        const tab = resolveTab(ev.sessionId);
        if (tab) tab.downloads += 1;
        break;
      }
      case "Target.targetCreated": {
        if (!ownership) break;
        const decoded = decodeEvent(ev.method, ev.params);
        if (!decoded.success) break;
        const info = decoded.data.targetInfo;
        if (info.type === "page" && info.targetId && info.openerId && ownership.has(info.openerId)) {
          ownership.add(info.targetId);
        }
        break;
      }
      case "Target.targetDestroyed": {
        const decoded = decodeEvent(ev.method, ev.params);
        if (!decoded.success || !decoded.data.targetId) break;
        const destroyed = decoded.data.targetId;
        ownership?.remove(destroyed);
        forgetTarget(destroyed);
        break;
      }
      case "Target.detachedFromTarget": {
        const decoded = decodeEvent(ev.method, ev.params);
        if (decoded.success) forgetSession(decoded.data.sessionId);
        break;
      }
      case "Inspector.detached": {
        if (ev.sessionId !== undefined) forgetSession(ev.sessionId);
        break;
      }
      case "Network.requestWillBeSent": {
        const tab = resolveTab(ev.sessionId);
        if (tab) {
          tab.networkBuffer.ingestRequestWillBeSent(ev.params);
          if (!SAFE_METHODS.has(requestMethod(ev.params))) tab.writes += 1;
        }
        break;
      }
      case "Network.responseReceived": {
        const tab = resolveTab(ev.sessionId);
        if (tab) tab.networkBuffer.ingestResponseReceived(ev.params);
        break;
      }
      case "Network.loadingFinished": {
        const tab = resolveTab(ev.sessionId);
        if (tab) tab.networkBuffer.ingestLoadingFinished(ev.params);
        break;
      }
      case "Network.loadingFailed": {
        const tab = resolveTab(ev.sessionId);
        if (tab) tab.networkBuffer.ingestLoadingFailed(ev.params);
        break;
      }
      case "Runtime.consoleAPICalled": {
        const tab = resolveTab(ev.sessionId);
        if (tab) tab.consoleBuffer.ingestConsoleApi(ev.params);
        break;
      }
      case "Log.entryAdded": {
        const tab = resolveTab(ev.sessionId);
        if (tab) tab.consoleBuffer.ingestLogEntry(ev.params);
        break;
      }
      default:
        break;
    }
  };

  const consumeEvents = async (): Promise<void> => {
    for await (const ev of transport.events()) {
      // One bad event must not end the loop: nothing restarts it until the transport closes.
      try {
        handleEvent(ev);
      } catch (e: unknown) {
        console.warn(`[pi-browser-harness] CDP event handler failed for ${ev.method}:`, e);
      }
    }
  };

  const restartConsumer = (): void => {
    activeConsumer = activeConsumer.then(() => consumeEvents()).catch((e: unknown) => {
      console.warn("[pi-browser-harness] CDP event consumer crashed:", e);
    });
  };

  restartConsumer();
  transport.onClose(() => {
    // Everything, pending dialogs included, dies with the socket: the sessions those dialogs belonged to no longer exist, so a later takeDialog() correctly sees nothing.
    clearCurrent();
    tabs.clear();
    sessionIdToTargetId.clear();
    restartConsumer();
  });

  // Not in the typed command table (only Page.enable is), so the raw transport is used and only success is checked.
  // The enables are independent, so they go out together; the first failure wins.
  const enableDomains = async (sid: string): Promise<Result<void, CdpError>> => {
    const results = await Promise.all(ENABLED_DOMAINS.map((d) => transport.request(`${d}.enable`, {}, { sessionId: sid })));
    return results.find((r) => !r.success) ?? ok(undefined);
  };

  const req = async <M extends CdpMethod>(
    method: M,
    params: ParamsOf<M> | undefined,
    sid: string | null,
    opts: CallOpts = {},
  ): Promise<Result<ResultOf<M>, CdpError>> => {
    const raw = await transport.request(method, { ...(params ?? {}) }, {
      sessionId: sid,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    // A navigation command can return before its Page.frameNavigated event arrives, and a page info cached just
    // before it would then still describe the page it left.
    if (NAVIGATES.has(method)) {
      const tab = resolveTab(sid ?? undefined);
      if (tab) tab.pageInfoDirty = true;
    }
    if (!raw.success) return raw;
    return decodeResult(method, raw.data);
  };

  const attach = async (tid: string): Promise<Result<string, CdpError>> =>
    map(await req("Target.attachToTarget", { targetId: tid, flatten: true }, null), (d) => d.sessionId);

  // Callers that ignore the Result are best effort: the session may already be gone, which is the outcome they wanted anyway.
  const detachSession = async (sid: string): Promise<Result<void, CdpError>> =>
    map(await req("Target.detachFromTarget", { sessionId: sid }, null), () => undefined);

  const windowId = async (tid: string): Promise<Result<number, CdpError>> =>
    map(await req("Browser.getWindowForTarget", { targetId: tid }, null), (d) => d.windowId);

  // Attaches a new session to `tid` with every domain enabled. A previous session on the same target is detached only once the new one is live, so the tab's buffers and refs carry over without leaking the old session.
  const attachFresh = async (tid: string, pageInfoDirty: boolean): Promise<Result<string, CdpError>> => {
    const previous = tabs.get(tid)?.sessionId;
    const attached = await attach(tid);
    if (!attached.success) return attached;
    const sid = attached.data;
    bindSession(tid, sid, pageInfoDirty);
    const enabled = await enableDomains(sid);
    if (!enabled.success) {
      forgetSession(sid);
      await detachSession(sid);
      return enabled;
    }
    if (previous !== undefined && previous !== sid) await detachSession(previous);
    return ok(sid);
  };

  // Deduplicates concurrent re-attaches when parallel calls discover at once that Chrome dropped a tab's session.
  const reattaching = new Map<string, Promise<Result<string, CdpError>>>();
  const recoverDeadSession = (tid: string, deadSid: string): Promise<Result<string, CdpError>> => {
    const cur = tabs.get(tid)?.sessionId;
    if (cur !== undefined && cur !== deadSid) return Promise.resolve(ok(cur));
    const inflight = reattaching.get(tid);
    if (inflight) return inflight;
    const wasCurrent = targetId === tid && sessionId === deadSid;
    forgetSession(deadSid);
    const run = attachFresh(tid, true)
      .then((res) => {
        if (res.success && wasCurrent && targetId === null) {
          setCurrent(tid, res.data);
        }
        return res;
      })
      .finally(() => {
        reattaching.delete(tid);
      });
    reattaching.set(tid, run);
    return run;
  };

  const discoverPages = async (): Promise<Result<ReadonlyArray<PageTarget>, CdpError>> => {
    const discovering = await req("Target.setDiscoverTargets", { discover: true }, null);
    if (!discovering.success) return discovering;
    return map(await req("Target.getTargets", {}, null), (r) => r.targetInfos.filter((t) => t.type === "page"));
  };

  // Drops dead owned targets, then adopts live pages in the harness window that an owned tab opened (directly or
  // through a chain of owned openers). A tab the user, or another agent, put in that window has no owned opener and
  // is left alone, so it is never closed at shutdown.
  // The harness window is only ever one the harness created and recorded (its seed target or its window id). It is
  // never inferred from an arbitrary owned tab: owned tabs can sit in the user's own window (a session's tab group),
  // and treating that window as the harness's would adopt and later close the user's tabs.
  const adoptHarnessWindowTabs = async (
    registry: OwnershipRegistry,
    allPages: ReadonlyArray<PageTarget>,
    live: ReadonlySet<string>,
  ): Promise<void> => {
    const survivors = reconcileOwnership(registry, live);
    if (survivors.length === 0) {
      registry.setHarnessWindowId(undefined);
      return;
    }
    const recordedTarget = registry.harnessWindow();
    let anchorWindowId = registry.harnessWindowId();
    if (recordedTarget !== undefined && live.has(recordedTarget)) {
      const win = await windowId(recordedTarget);
      if (win.success) anchorWindowId = win.data;
    }
    if (anchorWindowId === undefined) return;
    const windows = await Promise.all(allPages.map((p) => windowId(p.targetId)));
    if (!windows.some((r) => r.success && r.data === anchorWindowId)) {
      // The recorded window is gone; a new one is created on demand.
      registry.setHarnessWindowId(undefined);
      return;
    }
    registry.setHarnessWindowId(anchorWindowId);
    const inAnchor = new Set(
      allPages.filter((_, i) => {
        const r = windows[i];
        return r?.success === true && r.data === anchorWindowId;
      }).map((p) => p.targetId),
    );
    const windowMates = allPages.filter((p) => inAnchor.has(p.targetId) && !registry.isBorrowed(p.targetId));
    const owned = new Set(registry.list().filter((id) => !registry.isBorrowed(id)));
    for (let grew = true; grew;) {
      grew = false;
      for (const p of windowMates) {
        if (!owned.has(p.targetId) && p.openerId !== undefined && owned.has(p.openerId)) {
          owned.add(p.targetId);
          grew = true;
        }
      }
    }
    // One replaceAll, one change notification: adding per page would persist state once per tab.
    registry.replaceAll([...owned]);
    // The window's seed tab may have closed; any owned tab still in that window can stand in as its handle.
    const recorded = registry.harnessWindow();
    if (recorded === undefined || !inAnchor.has(recorded)) {
      registry.setHarnessWindow([...owned].find((id) => inAnchor.has(id)));
    }
  };

  const pruneDeadTabs = (live: ReadonlySet<string>): void => {
    for (const tid of [...tabs.keys()]) {
      if (!live.has(tid)) forgetTarget(tid);
    }
  };

  // First live owned page; otherwise a seeded one; otherwise a fresh about:blank (in its own window when ownership is tracked).
  const pickOrCreateTarget = async (live: ReadonlySet<string>): Promise<Result<string, CdpError>> => {
    const ownedLive = ownership?.list().find((id) => live.has(id));
    if (ownedLive !== undefined) return ok(ownedLive);
    if (createSeedTarget) return createSeedTarget();
    const created = await req(
      "Target.createTarget",
      // background keeps the new window behind whatever app the user is in (no macOS activation).
      { url: "about:blank", ...(ownership ? { newWindow: true, background: true } : {}) },
      null,
    );
    if (!created.success) return created;
    const tid = created.data.targetId;
    if (ownership) {
      ownership.setHarnessWindow(tid);
      ownership.add(tid);
      const win = await windowId(tid);
      if (win.success) ownership.setHarnessWindowId(win.data);
    }
    return ok(tid);
  };

  const currentTab = (): TabSession | undefined => {
    const tid = scopedTargetId();
    return tid ? tabs.get(tid) : undefined;
  };

  const session: CdpSession = {
    async attachFirstPage() {
      const pages = await discoverPages();
      if (!pages.success) return pages;
      const live: ReadonlySet<string> = new Set(pages.data.map((p) => p.targetId));
      if (ownership) await adoptHarnessWindowTabs(ownership, pages.data, live);
      pruneDeadTabs(live);
      const picked = await pickOrCreateTarget(live);
      if (!picked.success) return picked;
      const tid = picked.data;
      // Always a fresh session: callers reach this on start or after the current session was reported dead.
      const attached = await attachFresh(tid, false);
      if (!attached.success) return attached;
      setCurrent(tid, attached.data);
      return ok({ targetId: tid, sessionId: attached.data });
    },
    async switchTo(tid, opts) {
      if (opts?.activate !== false) {
        const activated = await req("Target.activateTarget", { targetId: tid }, null);
        if (!activated.success) return activated;
      }
      const existing = tabs.get(tid);
      if (existing) {
        setCurrent(tid, existing.sessionId);
        return ok(undefined);
      }
      const attached = await attachFresh(tid, true);
      if (!attached.success) return attached;
      setCurrent(tid, attached.data);
      return ok(undefined);
    },
    attach,
    async detach(sid) {
      forgetSession(sid);
      return detachSession(sid);
    },
    async detachAll() {
      const sids = [...sessionIdToTargetId.keys()];
      clearCurrent();
      tabs.clear();
      sessionIdToTargetId.clear();
      await Promise.all(sids.map(detachSession));
    },
    sessionFor(tid) {
      return tabs.get(tid)?.sessionId;
    },
    windowId,
    current() {
      const tid = scopedTargetId();
      const sid = scopedSessionId();
      return sid && tid ? { sessionId: sid, targetId: tid } : null;
    },
    async withTarget(tid, fn) {
      if (!tabs.has(tid)) {
        const attached = await attachFresh(tid, true);
        if (!attached.success) return attached;
      }
      return ok(await scope.run(tid, fn));
    },
    peekDialog() {
      return currentTab()?.dialog ?? null;
    },
    setRefMap(refMap, refSig) {
      const tab = currentTab();
      if (!tab) return;
      // Copied so later mutation of the caller's maps cannot change what resolveRef sees.
      tab.refMap = new Map(refMap);
      tab.refSig = new Map(refSig);
    },
    resolveRef(ref) {
      const tab = currentTab();
      return tab?.refMap.get(ref);
    },
    refSignatures() {
      const tab = currentTab();
      return tab?.refSig ?? new Map();
    },
    refMappings() {
      const tab = currentTab();
      return tab?.refMap ?? new Map();
    },
    downloadCount() {
      return currentTab()?.downloads ?? 0;
    },
    writeRequestCount() {
      return currentTab()?.writes ?? 0;
    },
    async call(method, ...args) {
      const [params, opts] = args;
      const tid = scopedTargetId();
      const sid = scopedSessionId();
      // A scoped tab whose session is gone (closed mid-call) must not fall through to a browser-level send.
      if (sid === null && scope.getStore() !== undefined) {
        return err(cdpError("session_not_found", `no session for tab ${scope.getStore() ?? ""}`, method));
      }
      const first = await req(method, params, sid, opts);
      if (first.success || first.error.kind !== "session_not_found" || tid === null || sid === null) {
        return first;
      }
      // Chrome dropped this tab's CDP session (renderer swap, Memory Saver discard, or missed detach notice).
      // Re-attach the same target once and resend if the target itself is still alive.
      const recovered = await recoverDeadSession(tid, sid);
      if (!recovered.success) return first;
      return req(method, params, recovered.data, opts);
    },
    callOnTarget(method, params, sid, opts) {
      return req(method, params, sid, opts);
    },
    callBrowser(method, ...args) {
      const [params, opts] = args;
      return req(method, params, null, opts);
    },
    takeDialog() {
      const tab = currentTab();
      if (!tab) return null;
      const d = tab.dialog;
      tab.dialog = null;
      return d;
    },
    drainPageInfoInvalidations() {
      const tab = currentTab();
      if (!tab) return false;
      const dirty = tab.pageInfoDirty;
      tab.pageInfoDirty = false;
      return dirty;
    },
    drainNetworkBuffer(filter) {
      const tab = currentTab();
      if (!tab) return { records: [], total: 0, bufferOverflowed: false };
      return tab.networkBuffer.drain(filter);
    },
    drainConsoleBuffer(filter) {
      const tab = currentTab();
      if (!tab) return { records: [], total: 0, bufferOverflowed: false };
      return tab.consoleBuffer.drain(filter);
    },
  };
  return session;
};

export const evaluateJson = async <T>(
  session: CdpSession,
  expression: string,
  check: (v: unknown) => v is T,
  opts?: { sessionId?: string | undefined; timeoutMs?: number | undefined },
): Promise<Result<T, CdpError>> => {
  const params = {
    expression,
    returnByValue: true,
    awaitPromise: true,
  };
  const callOpts = opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {};
  const r = opts?.sessionId !== undefined
    ? await session.callOnTarget("Runtime.evaluate", params, opts.sessionId, callOpts)
    : await session.call("Runtime.evaluate", params, callOpts);
  if (!r.success) return r;
  const { result, exceptionDetails } = r.data;
  if (exceptionDetails !== undefined) {
    return err(cdpError("remote_error", exceptionDetails.text, "Runtime.evaluate"));
  }
  const value = result.value;
  if (!check(value)) {
    return err(cdpError("invalid_response", `unexpected evaluate shape (type: ${result.type}) for: ${expression.slice(0, 60)}`, "Runtime.evaluate"));
  }
  return ok(value);
};
