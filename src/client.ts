import { DAEMON_RECONNECT_METHOD } from "./daemon/protocol";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { parseJson } from "./schemas/parse";
import { type Result, err, ok } from "./util/result";
import { safeJs } from "./util/js-template";
import { type Mutex, createMutex } from "./util/mutex";
import { type CdpEndpoint, discoverEndpoint, isLoopbackWsUrl } from "./cdp/discovery";
import { isBrowserRunning } from "./profile/browser-process";
import { type CdpError, cdpError } from "./cdp/errors";
import type { CdpTransport } from "./cdp/types";
import { type CdpSession, createCdpSession } from "./cdp/session";
import { type OwnershipRegistry, type OwnershipSnapshot, createOwnershipRegistry, reconcileOwnership } from "./cdp/ownership";
import { ensureHarnessWindow, openAgentTab, pinIsLastUsedProfile } from "./cdp/target-factory";
import { maySelectTab, prepareTabGroups } from "./cdp/tab-group";
import { seedProfileWindow } from "./profile/bind";
import type { ProfilePin } from "./profile/store";
import type { DaemonStatus, DialogInfo, PageInfo, PageInfoResult, TabInfo } from "./cdp/types";
import { pageExpression } from "./util/js-source";
import { HANDOFF_MARK, OWNED_MARK, titleMarkExpression } from "./util/title-mark";

// REPL mode lets a later call declare the same const or let again, as the console does.
export const evaluateParams = (
  expression: string,
): { readonly expression: string; readonly returnByValue: true; readonly awaitPromise: true; readonly replMode: true } => ({
  expression: pageExpression(expression),
  returnByValue: true,
  awaitPromise: true,
  replMode: true,
});

const CLOSE_ATTEMPTS = 2;
const CLOSE_CONFIRM_MS = 2_500;
const CLOSE_POLL_MS = 100;

export type BrowserClientOptions = {
  readonly namespace: string;
  readonly transport: CdpTransport;
  readonly remote?: { readonly cdpUrl: string; readonly browserId: string };
  readonly initialOwnership?: OwnershipSnapshot;
  readonly profilePin?: ProfilePin | null;
  // Title of this session's tab group in the user's window; unset keeps agent tabs in the harness's own window.
  readonly tabGroupTitle?: string;
  // How long one close may take to show in Chrome's target list before it is sent again; tests shorten it.
  readonly closeConfirmMs?: number;
  // How start() finds the browser and decides whether it is on this machine. Each defaults to the real one.
  readonly discoverEndpoint?: () => Promise<Result<CdpEndpoint, CdpError>>;
  readonly isBrowserRunning?: () => Promise<boolean>;
  readonly onOwnershipChange?: (snapshot: {
    readonly ownedTargetIds: ReadonlyArray<string>;
    readonly handedOff: Readonly<Record<string, string>>;
    readonly harnessWindowTargetId: string | undefined;
    readonly harnessWindowId: number | undefined;
  }) => void;
};

export type BrowserClient = {
  readonly namespace: string;
  ensureAlive(): Promise<Result<void, CdpError>>;
  status(): DaemonStatus;
  // `reconnectNow` is for explicit human demand (/browser-setup, /browser-reload-daemon): it asks the
  // daemon to dial Chrome immediately even if it is cooling down after a failed attempt.
  // `attach: false` connects without attaching to (or opening) any tab: for work that only closes or lists tabs.
  start(opts?: { readonly reconnectNow?: boolean; readonly attach?: boolean }): Promise<Result<void, CdpError>>;
  // An open connection, without attaching to a tab or opening one when none is left.
  ensureConnected(): Promise<Result<void, CdpError>>;
  stop(): Promise<void>;
  detach(): Promise<void>;
  closeOwnedTabs(): Promise<void>;
  evaluateJs(expression: string, sessionId?: string, opts?: { readonly timeoutMs?: number }): Promise<Result<unknown, CdpError>>;
  pageInfo(): Promise<Result<PageInfoResult, CdpError>>;
  takeDialog(): DialogInfo | null;
  listTabs(includeInternal?: boolean): Promise<Result<ReadonlyArray<TabInfo>, CdpError>>;
  switchTab(targetId: string): Promise<Result<void, CdpError>>;
  newTab(url?: string): Promise<Result<string, CdpError>>;
  closeTab(targetId: string): Promise<Result<void, CdpError>>;
  owns(targetId: string): boolean;
  ownership(): OwnershipRegistry;
  current(): { readonly sessionId: string; readonly targetId: string } | null;
  // Runs `fn` against `targetId` instead of the current tab, without changing the current tab (see CdpSession.withTarget).
  withTab<T>(targetId: string, fn: () => Promise<T>): Promise<Result<T, CdpError>>;
  session(): CdpSession;
  transport(): CdpTransport;
  userDataDir(): string | undefined;
  profilePin(): ProfilePin | null;
  setProfilePin(pin: ProfilePin | null): void;
  profileContextId(): string | undefined;
  setProfileContextId(contextId: string | undefined): void;
  seedPinnedProfileWindow(): Promise<Result<string, CdpError>>;
  tabGroupTitle(): string | undefined;
  setTabGroupTitle(title: string | undefined): void;
  // True when agent tabs open as background tabs in the user's own window (see target-factory.ts openAgentTab).
  placesTabsInUserWindow(): Promise<boolean>;
  mutationMutex(): Mutex;
};

const HEALTH_TTL_MS = 30_000;
const PAGE_INFO_TTL_MS = 1_000;

const PageInfoPayload = Type.Object({
  url: Type.String(),
  title: Type.String(),
  w: Type.Number(),
  h: Type.Number(),
  sx: Type.Number(),
  sy: Type.Number(),
  pw: Type.Number(),
  ph: Type.Number(),
});

const pageInfoValidator = Compile(PageInfoPayload);

const parsePageInfoPayload = (raw: string): Result<PageInfo, CdpError> => {
  const parsed = parseJson(raw, pageInfoValidator);
  if (!parsed.success) {
    return err(cdpError("invalid_response", `page info payload is invalid: ${parsed.error}`));
  }
  const o = parsed.data;
  return ok({
    url: o.url,
    title: o.title,
    width: o.w,
    height: o.h,
    scrollX: o.sx,
    scrollY: o.sy,
    pageWidth: o.pw,
    pageHeight: o.ph,
  });
};

export const createBrowserClient = (opts: BrowserClientOptions): BrowserClient => {
  const transport = opts.transport;
  const ownership = createOwnershipRegistry(opts.initialOwnership);
  if (opts.onOwnershipChange) {
    const cb = opts.onOwnershipChange;
    ownership.onChange(() => {
      cb({
        ownedTargetIds: ownership.list(),
        handedOff: ownership.persistedHandoffs(),
        harnessWindowTargetId: ownership.harnessWindow(),
        harnessWindowId: ownership.harnessWindowId(),
      });
    });
  }
  // The first tab of a connection is made the same way as every later one.
  const session = createCdpSession(transport, ownership, () => openAgentTab(api));
  const mutationMutex = createMutex();
  let lastHealth = 0;
  let healthCheck: Promise<Result<void, CdpError>> | null = null;
  const pageCaches = new Map<string, { readonly info: PageInfo; readonly at: number }>();
  let remote: BrowserClientOptions["remote"] | null = opts.remote ?? null;
  let userDataDir: string | undefined;
  let profilePin: ProfilePin | null = opts.profilePin ?? null;
  let profileContextId: string | undefined;
  let tabGroupTitle: string | undefined = opts.tabGroupTitle;
  // A pin names a profile on this machine's disk and is applied by launching this machine's browser, so it is suspended (kept, not cleared) while the connected browser is somewhere else.
  let pinSuspended = false;
  const activePin = (): ProfilePin | null => (pinSuspended ? null : profilePin);
  const discover = opts.discoverEndpoint ?? discoverEndpoint;
  const localBrowserRunning = opts.isBrowserRunning ?? isBrowserRunning;

  // With a pin set the window must exist BEFORE anything attaches, or attachFirstPage's bare Target.createTarget lands in the focus-derived default profile.
  // A working tab group in the pinned profile makes the window unnecessary: the seed provider opens a grouped tab.
  const placesTabsInUserWindow = async (): Promise<boolean> => {
    if (process.env["PI_BROWSER_DEDICATED_WINDOW"] === "1") return false;
    const pin = activePin();
    if (!pin) return true;
    if (userDataDir !== undefined && userDataDir !== pin.userDataDir) return false;
    return pinIsLastUsedProfile(pin);
  };

  // The tab attachFirstPage opened because no owned tab was left (after browser_finish, or the user closing them),
  // while it is still blank. newTab hands it out instead of opening a second tab next to it.
  let seedTargetId: string | undefined;
  const attachFirstPage = async (): Promise<Result<{ readonly targetId: string; readonly sessionId: string }, CdpError>> => {
    const before = new Set(ownership.list());
    const picked = await session.attachFirstPage();
    if (picked.success) seedTargetId = before.has(picked.data.targetId) ? undefined : picked.data.targetId;
    return picked;
  };
  const seedIfPinned = async (): Promise<Result<void, CdpError>> => {
    if (!activePin()) return ok(undefined);
    if ((await prepareTabGroups(api)).success) return ok(undefined);
    // The pinned profile is the one Target.createTarget opens in: no window has to be seeded, and seeding one
    // (a --new-window relaunch) would raise Chrome and take focus.
    if (await placesTabsInUserWindow()) return ok(undefined);
    const window = await ensureHarnessWindow(api);
    if (!window.success) return window;
    return ok(undefined);
  };

  const start = async (opts: { readonly reconnectNow?: boolean; readonly attach?: boolean } = {}): Promise<Result<void, CdpError>> => {
    const attach = opts.attach !== false;
    if (transport.state() === "open" && (!attach || session.current())) return ok(undefined);
    let wsUrl: string;
    if (remote?.cdpUrl) {
      wsUrl = remote.cdpUrl;
    } else {
      const discovered = await discover();
      if (!discovered.success) return discovered;
      wsUrl = discovered.data.wsUrl;
      userDataDir = discovered.data.userDataDir;
      // No user-data-dir means the endpoint did not come from a port file here. It is remote if it names another host, or if no browser process runs on this machine either.
      pinSuspended = userDataDir === undefined && (!isLoopbackWsUrl(wsUrl) || !(await localBrowserRunning()));
    }
    const connected = await transport.connect(wsUrl, { timeoutMs: 10_000 });
    if (!connected.success) return connected;
    if (opts.reconnectNow) {
      // Only the daemon understands this; a direct Chrome transport answers "method not found",
      // which is fine because it has no cooldown to clear.
      const dialed = await transport.request(DAEMON_RECONNECT_METHOD, {}, { timeoutMs: 15_000 });
      if (!dialed.success && dialed.error.kind !== "remote_error") {
        await transport.close();
        return dialed;
      }
    }

    const newBrowserId: string = wsUrl.split("/").pop() ?? "unknown";
    if (remote?.browserId !== newBrowserId) {
      profileContextId = undefined;
    }
    remote = { cdpUrl: wsUrl, browserId: newBrowserId };
    if (!attach) {
      lastHealth = Date.now();
      pageCaches.clear();
      return ok(undefined);
    }
    const seeded = await seedIfPinned();
    if (!seeded.success) {
      await transport.close();
      return seeded;
    }
    const attached = await attachFirstPage();
    if (!attached.success) {
      await transport.close();
      return attached;
    }
    lastHealth = Date.now();
    pageCaches.clear();
    return ok(undefined);
  };

  const stop = async (): Promise<void> => {
    await transport.close();
    pageCaches.clear();
    lastHealth = 0;
  };

  const restart = async (): Promise<Result<void, CdpError>> => {
    await stop();
    return start();
  };

  const reattach = async (): Promise<Result<void, CdpError>> => {
    const seeded = await seedIfPinned();
    if (!seeded.success) return seeded;
    const reattached = await attachFirstPage();
    if (reattached.success) {
      pageCaches.clear();
      return ok(undefined);
    }
    return restart();
  };

  // Two probes: the browser one proves the socket works, the page one proves the current session does.
  // Only transport-level failures (closed socket, timeout) mean the connection is dead. A page probe that
  // fails for a page-level reason (navigation in flight, a throwing page) still proves the session routes,
  // so it counts as alive; only a dead session id triggers a re-attach.
  const checkHealth = async (): Promise<Result<void, CdpError>> => {
    if (transport.state() !== "open") return restart();
    // The socket is fine but no tab is current: the last one was closed or handed back. Attaching to another (or a
    // fresh) tab is enough; reconnecting would only drop and re-register with the daemon.
    if (!session.current()) return reattach();
    if (Date.now() - lastHealth < HEALTH_TTL_MS) return ok(undefined);
    const probe = await session.callBrowser("Target.getTargets", {}, { timeoutMs: 2_000 });
    if (!probe.success) return restart();
    lastHealth = Date.now();
    const jsProbe = await session.call("Runtime.evaluate", {
      expression: "1", returnByValue: true,
    }, { timeoutMs: 2_000 });
    if (jsProbe.success) return ok(undefined);
    switch (jsProbe.error.kind) {
      case "session_not_found":
        return reattach();
      case "transport_closed":
      case "timeout":
        return restart();
      case "discovery_failed":
      case "invalid_response":
      case "remote_error":
        return ok(undefined);
    }
  };

  const ensureConnected = (): Promise<Result<void, CdpError>> =>
    transport.state() === "open" ? Promise.resolve(ok(undefined)) : start({ attach: false });

  // Concurrent callers share one in-flight check, so two tools racing after a disconnect cannot both restart the transport.
  const ensureAlive = (): Promise<Result<void, CdpError>> => {
    if (healthCheck) return healthCheck;
    const running = checkHealth().finally(() => {
      healthCheck = null;
    });
    healthCheck = running;
    return running;
  };

  const evaluateJs = async (
    expression: string,
    sessionId?: string,
    opts?: { readonly timeoutMs?: number },
  ): Promise<Result<unknown, CdpError>> => {
    const params = evaluateParams(expression);
    const callOpts = opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {};
    const r = sessionId
      ? await session.callOnTarget("Runtime.evaluate", params, sessionId, callOpts)
      : await session.call("Runtime.evaluate", params, callOpts);
    if (!r.success) return r;
    if (r.data.exceptionDetails !== undefined) {
      return err(cdpError("remote_error", `JS evaluation failed: ${JSON.stringify(r.data.exceptionDetails)}`, "Runtime.evaluate"));
    }
    return ok(r.data.result.value);
  };

  const readPageInfo = async (): Promise<Result<PageInfo, CdpError>> => {
    const dirty = session.drainPageInfoInvalidations();
    const currentTid = session.current()?.targetId;
    const cached = currentTid ? pageCaches.get(currentTid) : undefined;
    if (cached && !dirty && Date.now() - cached.at < PAGE_INFO_TTL_MS) return ok(cached.info);
    const expr = safeJs`JSON.stringify((function(){var e=document.documentElement||{scrollWidth:0,scrollHeight:0};return {url:location.href,title:document.title,w:innerWidth,h:innerHeight,sx:scrollX,sy:scrollY,pw:e.scrollWidth,ph:e.scrollHeight};})())`;
    const raw = await evaluateJs(expr);
    if (!raw.success) return raw;
    if (typeof raw.data !== "string") return err(cdpError("invalid_response", "page info evaluation did not return a string"));
    const info = parsePageInfoPayload(raw.data);
    if (!info.success) return info;
    if (currentTid) pageCaches.set(currentTid, { info: info.data, at: Date.now() });
    return ok(info.data);
  };

  const pageInfo = async (): Promise<Result<PageInfoResult, CdpError>> => {
    const d = session.takeDialog();
    if (d) return ok({ kind: "dialog", dialog: d });
    const info = await readPageInfo();
    if (!info.success) return info;
    return ok({ kind: "page", ...info.data });
  };

  const listTabs = async (includeInternal = true): Promise<Result<ReadonlyArray<TabInfo>, CdpError>> => {
    const r = await session.callBrowser("Target.getTargets");
    if (!r.success) return r;
    const tabs = r.data.targetInfos
      .filter((t) => t.type === "page")
      .filter((t) => includeInternal || !t.url.startsWith("chrome://"))
      .map((t): TabInfo => ({
        targetId: t.targetId,
        title: t.title,
        url: t.url,
        owned: ownership.has(t.targetId) && !ownership.isBorrowed(t.targetId),
      }));
    const live = new Set(tabs.map((t) => t.targetId));
    reconcileOwnership(ownership, live);
    for (const tid of pageCaches.keys()) {
      if (!live.has(tid)) pageCaches.delete(tid);
    }
    return ok(tabs);
  };

  const switchTab = async (targetId: string): Promise<Result<void, CdpError>> => {
    const owned = ownership.has(targetId);
    // An owned tab is selected inside the harness window so it renders. A borrowed tab, or an owned tab in the user's
    // window (a grouped tab), is attached without selecting it, so the tab the user is looking at never changes.
    const r = await session.switchTo(targetId, { activate: owned && (await maySelectTab(api, targetId)) });
    if (!r.success) return r;
    // Only decorate tabs created by the harness. Borrowed user tabs must not be modified just by attaching.
    if (owned) {
      await session.call("Runtime.evaluate", {
        expression: titleMarkExpression(ownership.handoffReason(targetId) !== undefined ? HANDOFF_MARK : OWNED_MARK),
      });
    }
    return ok(undefined);
  };

  // The seed tab, when it is still current, owned and blank: it was opened only so a session had a tab to stand on.
  const blankSeed = async (): Promise<string | undefined> => {
    const seed = seedTargetId;
    if (seed === undefined || session.current()?.targetId !== seed || !ownership.has(seed)) return undefined;
    const info = await session.callBrowser("Target.getTargetInfo", { targetId: seed });
    return info.success && info.data.targetInfo.url.startsWith("about:blank") ? seed : undefined;
  };
  const newTab = async (url?: string): Promise<Result<string, CdpError>> => {
    const reusable = await blankSeed();
    seedTargetId = undefined;
    const opened = reusable !== undefined ? ok(reusable) : await openAgentTab(api);
    if (!opened.success) return opened;
    const tabId = opened.data;

    const switched = await switchTab(tabId);
    if (!switched.success) return switched;
    if (url && url !== "about:blank") {
      const nav = await session.call("Page.navigate", { url });
      if (!nav.success) return nav;
    }
    return ok(tabId);
  };

  // True once Chrome no longer lists the target, false if it still does at the deadline, undefined when the list
  // cannot be read (then the close is taken at its word, as before).
  const targetGone = async (targetId: string, timeoutMs: number): Promise<boolean | undefined> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = await session.callBrowser("Target.getTargets", {}, { timeoutMs: 2_000 });
      if (!r.success) return undefined;
      if (!r.data.targetInfos.some((t) => t.targetId === targetId)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, CLOSE_POLL_MS));
    }
  };

  // Chrome answers Target.closeTarget with success even when it then keeps the tab: a tab closed while its page is
  // still loading stays open. So the close is checked against Chrome's own target list and sent once more if the
  // tab is still there; the tab leaves the owned list only once it is gone, so a tab left open is not lost track of.
  const closeTab = async (targetId: string): Promise<Result<void, CdpError>> => {
    for (let attempt = 1; attempt <= CLOSE_ATTEMPTS; attempt++) {
      const r = await session.callBrowser("Target.closeTarget", { targetId });
      if (!r.success) return r;
      const gone = await targetGone(targetId, opts.closeConfirmMs ?? CLOSE_CONFIRM_MS);
      if (gone !== false) {
        ownership.remove(targetId);
        return ok(undefined);
      }
    }
    return err(
      cdpError(
        "timeout",
        `Chrome accepted the close but tab ${targetId} is still open after ${CLOSE_ATTEMPTS} attempts (a page that is still loading can ignore a close); wait for it to load, then close it again`,
        "Target.closeTarget",
      ),
    );
  };

  const closeOwnedTabs = async (): Promise<void> => {
    for (const id of ownership.list()) {
      if (ownership.isBorrowed(id)) continue;
      // A tab handed to the user is theirs to finish: leave it open, and keep it (with its handoff) in the saved
      // ownership, so the session can take it back after a reload or /resume.
      if (ownership.handoffReason(id) !== undefined) continue;
      const closed = await session.callBrowser("Target.closeTarget", { targetId: id });
      // A remote error means the browser answered (typically "no target with given id"): the tab is gone either way. A transport failure means nothing was closed, so keep the record for the next attempt.
      if (closed.success || closed.error.kind === "remote_error") ownership.remove(id);
    }
    ownership.setHarnessWindow(undefined);
    ownership.setHarnessWindowId(undefined);
  };

  const status = (): DaemonStatus => ({
    alive: transport.state() === "open" && session.current() !== null,
    sessionId: session.current()?.sessionId ?? null,
    namespace: opts.namespace,
    ...(remote?.browserId !== undefined ? { remoteBrowserId: remote.browserId } : {}),
  });

  const detach = async (): Promise<void> => {
    if (transport.state() !== "open") return;
    await session.detachAll();
  };

  const api: BrowserClient = {
    namespace: opts.namespace,
    ensureAlive, ensureConnected, status, start, stop, detach, closeOwnedTabs,
    evaluateJs, pageInfo,
    takeDialog: () => session.takeDialog(),
    listTabs, switchTab, newTab, closeTab,
    owns: (id: string) => ownership.has(id),
    ownership: () => ownership,
    current: () => session.current(),
    withTab: (targetId, fn) => session.withTarget(targetId, fn),
    session: () => session,
    transport: () => transport,
    userDataDir: () => userDataDir,
    profilePin: activePin,
    setProfilePin: (pin) => {
      const changed = pin === null
        ? profilePin !== null
        : profilePin?.userDataDir !== pin.userDataDir || profilePin.profileDir !== pin.profileDir;
      profilePin = pin;
      if (changed) {
        profileContextId = undefined;
      }
    },
    profileContextId: () => profileContextId,
    setProfileContextId: (contextId) => {
      profileContextId = contextId;
    },
    seedPinnedProfileWindow: async () => {
      const pin = activePin();
      if (!pin) {
        return err(cdpError("discovery_failed", "no browser profile is selected — run /browser-profile"));
      }
      return seedProfileWindow(api, pin);
    },
    tabGroupTitle: () => tabGroupTitle,
    placesTabsInUserWindow,
    setTabGroupTitle: (title) => {
      tabGroupTitle = title;
    },
    mutationMutex: () => mutationMutex,
  };
  return api;
};
