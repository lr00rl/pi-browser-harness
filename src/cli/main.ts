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
import { readBackgroundMode, readPin } from "../profile/store";
import { setNeverActivate } from "../util/activation";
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

  // PBH_SOCKET points pbh at another daemon (the live end-to-end check); a missing daemon is then an error, since
  // only the default one is pbh's to start.
  const socketPath = process.env["PBH_SOCKET"] ?? DAEMON_SOCKET_PATH;
  const daemonUp = socketPath === DAEMON_SOCKET_PATH ? await ensureDaemon() : await isDaemonRunning(2_000, socketPath);
  if (!daemonUp) return fail(`No browser daemon on ${socketPath}. Run /browser-setup in pi, or check the socket.`);

  const namespace = sessionNamespace(process.cwd(), opts.session);
  setNeverActivate(await readBackgroundMode());
  const saved = readSessionOwnership(namespace);
  const client = createBrowserClient({
    namespace,
    transport: createDaemonTransport(namespace, socketPath),
    profilePin: await readPin(),
    tabGroupTitle: `pbh · ${namespace.slice(4, 26)}`,
    ...(saved.ownedTargetIds !== undefined || saved.harnessWindowTargetId !== undefined ? { initialOwnership: saved } : {}),
    onOwnershipChange: (snap) => {
      writeSessionOwnership(namespace, {
        ownedTargetIds: snap.ownedTargetIds,
        ...(snap.harnessWindowTargetId !== undefined ? { harnessWindowTargetId: snap.harnessWindowTargetId } : {}),
        ...(snap.harnessWindowId !== undefined ? { harnessWindowId: snap.harnessWindowId } : {}),
      });
    },
  });

  const started = await client.start();
  if (!started.success) return fail(`Cannot connect to the browser: ${started.error.message}`);
  const ac = new AbortController();
  process.once("SIGINT", () => {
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
    // browser_run_script runs files only from tmpdir, cwd or BH_SCRIPT_DIR; a piped script goes to a private temp file.
    const source = opts.file !== undefined && opts.file !== "-" ? readFileSync(opts.file, "utf8") : await readStdin();
    const dir = mkdtempSync(join(tmpdir(), "pbh-"));
    const path = join(dir, "script.mjs");
    writeFileSync(path, source);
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

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.exitCode = fail(e instanceof Error ? e.message : String(e));
  },
);
