// bin/pbh: the browser harness from a shell, for agents that are not pi (Claude Code, Codex, a script). It connects
// to the same daemon as pi, with the same tools and rules, under its own ownership namespace per working directory.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBrowserClient } from "../client";
import { createDaemonTransport } from "../daemon/transport";
import { DAEMON_SOCKET_PATH } from "../daemon/protocol";
import { ensureDaemon, isDaemonRunning } from "../daemon/spawn";
import { daemonCodeState, describeDaemon, readDaemonInfo } from "../daemon/info-client";
import { readBackgroundMode, readBorrowMode, readPin } from "../profile/store";
import { setNeverActivate } from "../util/activation";
import { setAutoApproveBorrow } from "../util/borrow-mode";
import { lookupBrowserTool } from "../util/tool";
import { headlessHost } from "../host";
import { readSessionOwnership, sessionNamespace, writeSessionOwnership } from "./session";
import { guideText } from "./guide";
import { USAGE, parseArgs } from "./args";
import "../registry";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const version = (): string => {
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    return typeof pkg === "object" && pkg !== null && "version" in pkg && typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
};

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString("utf8");
};

const fail = (message: string): number => {
  process.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
  return 1;
};

const main = async (argv: ReadonlyArray<string>): Promise<number> => {
  const opts = parseArgs(argv);
  if (typeof opts === "string") return opts === USAGE ? (process.stdout.write(USAGE), 0) : fail(opts);
  if (opts.command === "guide") {
    process.stdout.write(guideText(version()));
    return 0;
  }
  if (opts.command !== "run" && opts.command !== "status" && opts.command !== "finish") return fail(USAGE);
  // The script is read before anything connects, so a missing file or an empty terminal touches no browser. A terminal
  // on stdin would wait for EOF forever, and Ctrl-C could not stop the read.
  let source: string | undefined;
  if (opts.command === "run") {
    const fromStdin = opts.file === undefined || opts.file === "-";
    if (fromStdin && process.stdin.isTTY) return fail("pbh run: give a script file, or pipe one in (pbh run - < task.mjs).");
    try {
      source = fromStdin ? await readStdin() : readFileSync(opts.file, "utf8");
    } catch (e) {
      return fail(`pbh run: cannot read the script: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (source.trim() === "") return fail("pbh run: the script is empty.");
  }

  // PBH_SOCKET points pbh at another daemon (the live end-to-end check); a missing daemon is then an error, since
  // only the default one is pbh's to start.
  const socketPath = process.env["PBH_SOCKET"] ?? DAEMON_SOCKET_PATH;
  const daemonUp = socketPath === DAEMON_SOCKET_PATH ? await ensureDaemon() : await isDaemonRunning(2_000, socketPath);
  if (!daemonUp) return fail(`No browser daemon on ${socketPath}. Run /browser-setup in pi, or check the socket.`);

  const namespace = sessionNamespace(process.cwd(), opts.session);
  setNeverActivate(await readBackgroundMode());
  setAutoApproveBorrow(await readBorrowMode());
  const saved = readSessionOwnership(namespace);
  const client = createBrowserClient({
    namespace,
    transport: createDaemonTransport(namespace, socketPath),
    profilePin: await readPin(),
    tabGroupTitle: `pbh · ${namespace.slice(4, 26)}`,
    initialOwnership: saved,
    onOwnershipChange: (snap) => {
      writeSessionOwnership(namespace, {
        ownedTargetIds: snap.ownedTargetIds,
        ...(Object.keys(snap.handedOff).length > 0 ? { handedOff: snap.handedOff } : {}),
        ...(snap.harnessWindowTargetId !== undefined ? { harnessWindowTargetId: snap.harnessWindowTargetId } : {}),
        ...(snap.harnessWindowId !== undefined ? { harnessWindowId: snap.harnessWindowId } : {}),
      });
    },
  });

  // status and finish only list or close tabs; attaching would open a blank tab in the user's Chrome when none is left.
  const started = await client.start(opts.command === "run" ? {} : { attach: false });
  if (!started.success) return fail(`Cannot connect to the browser: ${started.error.message}`);
  // The first Ctrl-C aborts the script and lets pbh disconnect cleanly; a second one exits at once.
  const ac = new AbortController();
  process.on("SIGINT", () => {
    if (ac.signal.aborted) process.exit(130);
    ac.abort();
  });
  const ctx = { signal: ac.signal, extensionCtx: headlessHost(process.cwd(), namespace) };
  try {
    if (opts.command === "status") {
      const info = await readDaemonInfo(client.transport());
      const tabs = client.ownership().list();
      process.stdout.write([...describeDaemon(info, daemonCodeState(info)), `Session: ${namespace}`, `Tabs: ${tabs.length === 0 ? "none" : tabs.join(", ")}`].join("\n") + "\n");
      return 0;
    }
    if (opts.command === "finish") {
      const finished = await lookupBrowserTool("browser_finish")?.invoke(client, {}, ctx);
      if (!finished?.success) return fail(finished?.error.message ?? "browser_finish is missing");
      process.stdout.write(`${finished.data.text}\n`);
      return 0;
    }
    // browser_run_script runs files only from tmpdir, cwd or BH_SCRIPT_DIR; the script goes to a private temp file.
    const dir = mkdtempSync(join(tmpdir(), "pbh-"));
    const path = join(dir, "script.mjs");
    writeFileSync(path, source ?? "");
    try {
      const ran = await lookupBrowserTool("browser_run_script")?.invoke(client, { path, timeoutMs: opts.timeoutSeconds * 1000 }, ctx);
      if (!ran?.success) return fail(ran?.error.message ?? "browser_run_script is missing");
      process.stdout.write(`${ran.data.text}\n`);
      return 0;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await client.stop();
  }
};

// An aborted or timed-out script may still hold timers or sockets (it cannot be killed from inside this process), so
// pbh exits explicitly instead of waiting for the event loop to drain, once stdout has flushed (pipes are async here).
const exit = (code: number): void => {
  process.stdout.write("", () => process.exit(code));
};

main(process.argv.slice(2)).then(exit, (e: unknown) => {
  exit(fail(e instanceof Error ? e.message : String(e)));
});
