// /browser-restart-daemon and the daemon lines of /browser-status. The daemon outlives every pi session and only
// /browser-setup ever started one, so after a code change it kept serving the old code until someone killed it by hand.
import { execFile } from "node:child_process";
import type { BrowserClient } from "./client";
import { checkPortFiles } from "./cdp/discovery";
import { DAEMON_SOCKET_PATH } from "./daemon/protocol";
import { daemonCodeState, describeDaemon, readDaemonInfo } from "./daemon/info-client";
import { isDaemonRunning } from "./daemon/spawn";
import { performSetup, type SetupResult } from "./setup";
import type { ToolHost } from "./util/tool";
import { sleep } from "./util/sleep";
import { type Result, err, ok } from "./util/result";

const STOP_DEADLINE_MS = 5_000;

// A daemon too old to answer Daemon.info is found by its command line: the tsx-launched src/daemon/main.ts of a
// pi-browser-harness checkout. No `ps` (Windows) means none is found, and the restart says so.
const findOldDaemonPids = (): Promise<ReadonlyArray<number>> =>
  new Promise((resolve) => {
    execFile("ps", ["-axo", "pid=,command="], { timeout: 3_000 }, (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      const pids = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.includes("src/daemon/main.ts") && line.includes("pi-browser-harness"))
        .map((line) => Number(line.split(/\s+/)[0]))
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
      resolve(pids);
    });
  });

const waitUntilStopped = async (): Promise<boolean> => {
  const deadline = Date.now() + STOP_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (!(await isDaemonRunning(500))) return true;
    await sleep(200);
  }
  return false;
};

// Stops the running daemon (SIGTERM, so it releases its socket and Chrome connection) and starts this checkout's
// through the same path as /browser-setup. The caller has already asked the user: every pi session sharing the
// daemon loses its connection for a moment, and Chrome asks to allow remote debugging again.
export const restartDaemon = async (client: BrowserClient, ctx: ToolHost): Promise<SetupResult> => {
  const info = await readDaemonInfo(client.transport());
  const pids = info !== null ? [info.pid] : await findOldDaemonPids();
  if (pids.length === 0 && (await isDaemonRunning())) {
    return err(`A daemon answers on ${DAEMON_SOCKET_PATH} but its process could not be found. Stop it by hand, then run /browser-setup.`);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  if (!(await waitUntilStopped())) {
    return err(`The daemon (pid ${pids.join(", ")}) did not stop within ${STOP_DEADLINE_MS / 1000}s.`);
  }
  await client.stop();
  const started = await performSetup(client, ctx);
  return started.success ? ok(`Daemon restarted with this checkout's code.\n${started.data}`) : started;
};

export const confirmRestart = async (ctx: ToolHost): Promise<Result<void, string>> => {
  if (!ctx.hasUI) return ok(undefined);
  const yes = await ctx.ui.confirm(
    "Restart the browser daemon?",
    "Every pi session using the browser loses its connection for a moment, and Chrome asks to allow remote debugging again.",
  );
  return yes ? ok(undefined) : err("Restart cancelled.");
};

// The daemon, Chrome link and DevToolsActivePort lines of /browser-status.
export const daemonStatusLines = async (client: BrowserClient): Promise<ReadonlyArray<string>> => {
  const lines: string[] = [];
  if (client.transport().state() === "open") {
    const info = await readDaemonInfo(client.transport());
    lines.push(...describeDaemon(info, daemonCodeState(info)));
  } else {
    lines.push("Daemon: not connected from this session (run /browser-setup)");
  }
  const ports = await checkPortFiles();
  if (ports !== undefined) {
    if (ports.denied.length > 0) {
      lines.push(
        `DevToolsActivePort: unreadable (${ports.denied.join(", ")}). Give the terminal that started pi, or its tmux server, Full Disk Access.`,
      );
    } else if (ports.readable.length > 0) {
      lines.push(`DevToolsActivePort: readable (${ports.readable.join(", ")})`);
    } else {
      lines.push("DevToolsActivePort: not found (remote debugging is off, or the browser is not running)");
    }
  }
  return lines;
};
