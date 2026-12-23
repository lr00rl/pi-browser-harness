import { isRecord } from "../util/guards";

export type WireRequest = {
  readonly type: "request";
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
  // How long the daemon waits for Chrome's answer; see commandTimeoutFor.
  readonly timeoutMs?: number;
};

export type WireResponse = {
  readonly type: "response";
  readonly id: number;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: string;
  };
};

export type WireEvent = {
  readonly type: "event";
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
};

export const CONTROL_ACTIONS = ["register", "registered", "deregister", "shutdown"] as const;

export type ControlAction = (typeof CONTROL_ACTIONS)[number];

// Each action carries exactly the fields it needs, so a handler that has matched on `action`
// never has to re-check what the guard already proved.
export type WireRegister = { readonly type: "control"; readonly action: "register"; readonly clientId: string };
export type WireRegistered = { readonly type: "control"; readonly action: "registered"; readonly clientId: string };
export type WireDeregister = { readonly type: "control"; readonly action: "deregister"; readonly clientId: string };
export type WireShutdown = { readonly type: "control"; readonly action: "shutdown"; readonly reason?: string };

export type WireControl = WireRegister | WireRegistered | WireDeregister | WireShutdown;

export type WireMessage = WireRequest | WireResponse | WireEvent | WireControl;

const isControlAction = (v: unknown): v is ControlAction =>
  typeof v === "string" && CONTROL_ACTIONS.some((a) => a === v);

const isOptionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";

const isOptionalRecord = (v: unknown): v is Record<string, unknown> | undefined => v === undefined || isRecord(v);

const isWireControl = (v: Record<string, unknown>): v is WireControl => {
  const action = v["action"];
  if (!isControlAction(action)) return false;
  switch (action) {
    case "register":
    case "registered":
    case "deregister":
      return typeof v["clientId"] === "string";
    case "shutdown":
      return isOptionalString(v["reason"]);
  }
};

const isWireMessage = (v: unknown): v is WireMessage => {
  if (!isRecord(v)) return false;
  const t = v["type"];
  if (typeof t !== "string") return false;

  switch (t) {
    case "request": {
      if (typeof v["id"] !== "number") return false;
      if (typeof v["method"] !== "string") return false;
      if (!isOptionalRecord(v["params"])) return false;
      if (v["timeoutMs"] !== undefined && typeof v["timeoutMs"] !== "number") return false;
      return isOptionalString(v["sessionId"]);
    }
    case "response": {
      if (typeof v["id"] !== "number") return false;
      const errVal = v["error"];
      if (errVal !== undefined) {
        if (!isRecord(errVal)) return false;
        if (typeof errVal["message"] !== "string") return false;
        if (typeof errVal["code"] !== "number") return false;
        if (!isOptionalString(errVal["data"])) return false;
      }
      return true;
    }
    case "event": {
      if (typeof v["method"] !== "string") return false;
      if (!isOptionalRecord(v["params"])) return false;
      return isOptionalString(v["sessionId"]);
    }
    case "control":
      return isWireControl(v);
    default:
      return false;
  }
};

export const serialize = (msg: WireMessage): string => JSON.stringify(msg);

export const deserialize = (line: string): WireMessage | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isWireMessage(parsed)) return null;
  return parsed;
};

// Windows requires a named pipe (`\\.\pipe\<name>`); a Unix path is not a valid `net` listen/connect target there.
export const DAEMON_SOCKET_PATH =
  process.platform === "win32"
    ? "\\\\.\\pipe\\pi-browser-daemon"
    : "/tmp/pi-browser-daemon.sock";

// Every new daemon connection makes Chrome ask "Allow remote debugging?" again and brings Chrome forward. While Chrome
// is actively connected, the daemon stays alive indefinitely regardless of idle gaps; this timeout reaps an unattached
// daemon that has neither clients nor an open Chrome link.
export const DAEMON_IDLE_TIMEOUT_MS = 12 * 60 * 60 * 1000;

// macOS's `periodic daily` sweeps `/private/tmp` entries untouched for 3 days; refreshing the socket's timestamps keeps
// a long-lived daemon discoverable across multi-day spans.
export const SOCKET_KEEPFRESH_MS = 6 * 60 * 60 * 1000;

export const parseDaemonIdleTimeoutEnv = (env: NodeJS.ProcessEnv = process.env): number | "off" | undefined => {
  const raw = env["PI_BROWSER_DAEMON_IDLE_MS"]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return undefined;
  if (raw === "0" || raw === "off" || raw === "false" || raw === "never") return "off";
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
};

export const DAEMON_MAX_CLIENTS = 16;

// How long a caller waits for a Chrome connection before being told "not connected". The dial
// itself keeps going (see CDP_ATTEMPT_LIFETIME_MS): a human answering Chrome's "Allow remote
// debugging" prompt takes longer than any tool call should block.
export const CDP_CONNECT_TIMEOUT_MS = 10_000;

// How long one dial stays open waiting for Chrome. One dial is one "Allow" prompt, so the attempt
// must outlive a user who is away from the keyboard rather than be replaced by a fresh prompt.
export const CDP_ATTEMPT_LIFETIME_MS = 5 * 60 * 1000;

// After a dial fails outright (discovery failed, refused, denied, lifetime passed), no automatic
// re-dial happens until this cooldown passes; it doubles per consecutive failure up to the cap.
// An explicit Daemon.reconnect request (/browser-setup, /browser-reload-daemon) bypasses it.
export const CDP_RECONNECT_COOLDOWN_MS = 30_000;
export const CDP_RECONNECT_COOLDOWN_MAX_MS = 5 * 60 * 1000;

// The one request the daemon answers itself: clears the reconnect cooldown and dials Chrome now.
export const DAEMON_RECONNECT_METHOD = "Daemon.reconnect";

// Answered by the daemon itself, without dialing Chrome: who it is and what code it runs. A daemon older than this
// request forwards it to Chrome, which answers "method not found"; callers read that as "version unknown".
export const DAEMON_INFO_METHOD = "Daemon.info";

export type DaemonInfo = {
  readonly pid: number;
  readonly startedAt: number;
  // codeFingerprint of the daemon's code as loaded at startup; absent when it could not be read.
  readonly fingerprint?: string;
  // The script the daemon was started from.
  readonly entry?: string;
  // The Chrome connection: "open", "connecting", "cooldown", "disconnected" or "stopped", with a sentence when not open.
  readonly chrome: string;
  readonly chromeDetail?: string;
};

export const isDaemonInfo = (v: unknown): v is DaemonInfo =>
  isRecord(v) &&
  typeof v["pid"] === "number" &&
  typeof v["startedAt"] === "number" &&
  typeof v["chrome"] === "string" &&
  isOptionalString(v["fingerprint"]) &&
  isOptionalString(v["entry"]) &&
  isOptionalString(v["chromeDetail"]);

export const CDP_COMMAND_TIMEOUT_MS = 10_000;

// The longest a caller may ask the daemon to wait for one command (browser_execute_js's timeoutMs).
export const CDP_COMMAND_TIMEOUT_MAX_MS = 120_000;

// A request may lengthen the daemon's wait (a long-running script) but never shorten it below the default: short
// client-side probes already give up on their own, and a shorter daemon timer would only race them.
export const commandTimeoutFor = (req: { readonly timeoutMs?: number }): number =>
  Math.min(Math.max(req.timeoutMs ?? CDP_COMMAND_TIMEOUT_MS, CDP_COMMAND_TIMEOUT_MS), CDP_COMMAND_TIMEOUT_MAX_MS);
