// The extension's side of Daemon.info: what the running daemon says about itself, and how that compares with the code
// in this checkout. Free of pi so /browser-status, /browser-restart-daemon and bin/pbh can all use it.
import type { CdpTransport } from "../cdp/types";
import { DAEMON_INFO_METHOD, type DaemonInfo, isDaemonInfo } from "./protocol";
import { DAEMON_ENTRY, codeFingerprint } from "./fingerprint";

// null when the daemon cannot say: it predates Daemon.info (Chrome answers "method not found" for it) or did not answer.
export const readDaemonInfo = async (transport: CdpTransport): Promise<DaemonInfo | null> => {
  if (transport.state() !== "open") return null;
  const r = await transport.request(DAEMON_INFO_METHOD, {}, { timeoutMs: 3_000 });
  return r.success && isDaemonInfo(r.data) ? r.data : null;
};

export type CodeState = "current" | "changed" | "unknown";

export const daemonCodeState = (info: DaemonInfo | null, local: string | undefined = codeFingerprint(DAEMON_ENTRY)): CodeState => {
  if (info?.fingerprint === undefined || local === undefined) return "unknown";
  return info.fingerprint === local ? "current" : "changed";
};

const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

const span = (ms: number): string => {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

// The daemon part of /browser-status, as plain lines.
export const describeDaemon = (info: DaemonInfo | null, code: CodeState, now: number = Date.now()): ReadonlyArray<string> => {
  if (info === null) {
    return [
      "Daemon: running, but it predates version reporting, so its code cannot be checked. Run /browser-restart-daemon once to load this checkout's daemon.",
    ];
  }
  const codeLine = code === "current"
    ? "code matches this checkout"
    : code === "changed"
      ? "code changed since it started; run /browser-restart-daemon to load it"
      : "code version unknown";
  return [
    `Daemon: pid ${info.pid}, up since ${clock(info.startedAt)} (${span(now - info.startedAt)}), ${codeLine}`,
    `Chrome link: ${info.chrome}${info.chromeDetail !== undefined ? ` (${info.chromeDetail})` : ""}`,
  ];
};
