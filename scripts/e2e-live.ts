// Live end-to-end check against a throwaway Chrome: its own user-data-dir, port and daemon socket, so the user's
// Chrome and daemon are never touched. Drives the real tools (BrowserTool.invoke) over a local fixture.
//
//   npm run e2e                 headless; nothing appears on screen
//   npm run e2e -- --windowed   a real window, opened in the background (macOS: open -g), for what headless cannot
//                               show (tab groups, focus); it appears on screen behind the current app
//   npm run e2e -- --force      run even when nothing changed since the last full pass
//
// A full pass records a fingerprint of src/ and this script under node_modules/.cache; an unchanged rerun skips.
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBrowserClient } from "../src/client";
import { createDaemon } from "../src/daemon/index";
import { createIpcServer } from "../src/daemon/server";
import { createCdpBridge } from "../src/daemon/bridge";
import { createDaemonTransport } from "../src/daemon/transport";
import { readDaemonInfo } from "../src/daemon/info-client";
import { headlessHost } from "../src/host";
import { lookupBrowserTool } from "../src/util/tool";
import { ok } from "../src/util/result";
import "../src/registry";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = [
  process.env["CHROME_BIN"],
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
].find((p): p is string => p !== undefined && p !== "" && existsSync(p));
const WINDOWED = process.argv.includes("--windowed");
const FORCE = process.argv.includes("--force") || process.env["PBH_E2E_FORCE"] === "1";
const CACHE = join(ROOT, "node_modules", ".cache", "pbh-e2e.json");

let passed = 0;
let failed = 0;
const check = (cond: boolean, label: string, detail = ""): void => {
  if (cond) {
    passed++;
    console.log(`  ok   ${label}`);
  } else {
    failed++;
    console.error(`  FAIL ${label}${detail !== "" ? `\n       ${detail.split("\n").slice(0, 6).join("\n       ")}` : ""}`);
  }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const fingerprint = (): string => {
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".ts")) hash.update(path.slice(ROOT.length)).update(readFileSync(path));
    }
  };
  walk(join(ROOT, "src"));
  hash.update(readFileSync(fileURLToPath(import.meta.url)));
  return `${WINDOWED ? "windowed" : "headless"}:${hash.digest("hex").slice(0, 16)}`;
};

const PAGES: Record<string, string> = {
  "/": `<title>Fixture</title><h1>Fixture</h1>
<button id="top" onclick="document.getElementById('out').textContent='top clicked'">Top button</button>
<p id="out">nothing yet</p>
<a id="pop" href="/second.html" target="_blank">Open second</a>
<iframe id="frame" src="/frame.html" style="width:320px;height:90px"></iframe>
<div style="height:3000px"></div><button id="far">Far button</button>`,
  "/frame.html": `<button onclick="parent.document.getElementById('out').textContent='inner clicked'">Inner button</button>`,
  "/second.html": "<title>Second</title><p>second page</p>",
};

// The macOS app in front, by bundle name; used only in windowed mode to show that nothing took focus.
const frontApp = (): Promise<string> =>
  new Promise((resolve) => {
    execFile("lsappinfo", ["front"], (e, asn) => {
      if (e) {
        resolve("unknown");
        return;
      }
      execFile("lsappinfo", ["info", "-only", "name", asn.trim()], (e2, out) => {
        resolve(e2 ? "unknown" : out.trim());
      });
    });
  });

const refOf = (snapshot: string, name: string): string | undefined =>
  new RegExp(`"${name}"[^\\n]*\\[(e\\d+)\\]`).exec(snapshot)?.[1];

async function main(): Promise<void> {
  if (CHROME === undefined) {
    // Locally a missing Chrome is a skip; in CI it would make a green run that checked nothing.
    console.log("SKIP: no Chrome found (set CHROME_BIN)");
    if (process.env["CI"]) process.exitCode = 1;
    return;
  }
  const print = fingerprint();
  if (!FORCE && existsSync(CACHE) && readFileSync(CACHE, "utf8").includes(print)) {
    console.log(`SKIP: unchanged since the last full pass (${print}); pass --force to run anyway`);
    return;
  }
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(PAGES[req.url ?? "/"] ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  const udd = mkdtempSync(join(tmpdir(), "pbh-e2e-"));
  const port = 9600 + Math.floor(Math.random() * 300);
  const chromeArgs = [`--user-data-dir=${udd}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check", "about:blank"];
  // Headless macOS x64 VMs (e.g. GitHub's macos-26-intel) lack a hardware GPU and freeze compositor frames on
  // backgrounded tabs after a target=_blank popup activates; disabling GPU + backgrounding/occlusion throttling
  // keeps Input.dispatchMouseEvent responsive on non-active tabs in headless mode.
  const headlessArgs = [
    "--headless=new",
    "--disable-gpu",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=CalculateNativeWinOcclusion",
  ];
  const frontBefore = WINDOWED ? await frontApp() : "";
  const chrome = WINDOWED && process.platform === "darwin"
    ? spawn("open", ["-g", "-n", "-a", "Google Chrome", "--args", ...chromeArgs], { stdio: "ignore" })
    : spawn(CHROME, [...(WINDOWED ? [] : headlessArgs), ...chromeArgs], { stdio: "ignore", detached: true });
  let daemon: ReturnType<typeof createDaemon> | undefined;
  let wsUrl: string | undefined;
  try {
    for (let i = 0; i < 60 && wsUrl === undefined; i++) {
      await sleep(250);
      try {
        const version: unknown = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        if (typeof version === "object" && version !== null && "webSocketDebuggerUrl" in version && typeof version.webSocketDebuggerUrl === "string") {
          wsUrl = version.webSocketDebuggerUrl;
        }
      } catch {
        // Not up yet.
      }
    }
    if (wsUrl === undefined) {
      check(false, "the throwaway Chrome exposed DevTools");
      return;
    }
    const endpoint = wsUrl;
    const socketPath = join(udd, "daemon.sock");
    daemon = createDaemon({
      ipcServer: createIpcServer({ socketPath }),
      cdpBridge: createCdpBridge({ discoverWsUrl: () => Promise.resolve(ok(endpoint)) }),
      exit: () => undefined,
      log: () => undefined,
    });
    await daemon.start();
    const client = createBrowserClient({
      namespace: "e2e",
      transport: createDaemonTransport("e2e", socketPath),
      remote: { cdpUrl: endpoint, browserId: endpoint.split("/").pop() ?? "" },
    });
    const started = await client.start();
    check(started.success, "the client connects through its own daemon", started.success ? "" : started.error.message);
    if (!started.success) return;

    const ctx = { signal: undefined, extensionCtx: headlessHost(ROOT, "e2e") };
    const tool = async (name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string; details?: unknown }> => {
      const found = lookupBrowserTool(name);
      if (found === undefined) return { ok: false, text: `no tool ${name}` };
      const r = await found.invoke(client, args, ctx);
      return r.success ? { ok: true, text: r.data.text, details: r.data.details } : { ok: false, text: r.error.message };
    };
    const read = async (expression: string, tab?: string): Promise<string> =>
      (await tool("browser_execute_js", { expression, ...(tab !== undefined ? { tab } : {}) })).text;

    const info = await readDaemonInfo(client.transport());
    check(info?.pid === process.pid && info.fingerprint !== undefined, "Daemon.info reports this daemon and its code fingerprint");

    const opened = await tool("browser_new_tab", { url: `${origin}/`, task: "e2e fixture" });
    check(opened.ok, "a task tab opens on the fixture", opened.text);
    await tool("browser_wait_for", { text: "Top button" });
    const fixtureTab = client.current()?.targetId ?? "";
    // The title Chrome shows in the tab strip, for a full target id or its 8-character prefix.
    const titleOf = async (id: string): Promise<string> => {
      const r = await client.session().callBrowser("Target.getTargets", {});
      return r.success ? (r.data.targetInfos.find((t) => t.targetId.toLowerCase().startsWith(id.toLowerCase()))?.title ?? "") : "";
    };
    const fixtureTitle = await titleOf(fixtureTab);
    check(fixtureTitle.startsWith("\u{1F7E2} "), "an agent tab carries the green title mark after its page loads", fixtureTitle);

    const snap = await tool("browser_snapshot");
    const innerRef = refOf(snap.text, "Inner button");
    check(snap.ok && innerRef !== undefined, "the snapshot includes the same-site iframe's button with a ref", snap.text);
    if (innerRef !== undefined) {
      const clicked = await tool("browser_click", { ref: innerRef });
      check(clicked.ok, "a ref inside the iframe can be clicked", clicked.text);
      check((await read("document.getElementById('out').textContent")).includes("inner clicked"), "the iframe click reached the iframe's button");
    }

    const view = await tool("browser_snapshot", { scope: "viewport" });
    check(view.ok && view.text.includes("more nodes outside the viewport") && !view.text.includes("Far button"),
      "a viewport snapshot leaves out what is below the fold and says so", view.text.slice(-300));

    const popRef = refOf(snap.text, "Open second");
    const pop = popRef !== undefined ? await tool("browser_click", { ref: popRef }) : { ok: false, text: "no ref for the link" };
    const popId = /Opened tab ([0-9a-f]{8})/i.exec(pop.text)?.[1];
    check(pop.ok && popId !== undefined, "a target=_blank click reports the tab it opened", pop.text);
    if (popId !== undefined) {
      await sleep(500);
      const other = await tool("browser_snapshot", { tab: popId });
      check(other.ok && other.text.includes("second page"), "a snapshot with `tab` reads the other tab", other.text.slice(0, 300));
      const popTitle = await titleOf(popId);
      check(popTitle.startsWith("\u{1F7E2} "), "a tab the agent's page opened gets the green mark once the agent touches it", popTitle);
      check(client.current()?.targetId === fixtureTab, "the current tab did not move");
    }

    const handed = await tool("browser_handoff", { reason: "e2e check" });
    check(handed.ok, "a tab can be handed to the user", handed.text);
    const topRef = refOf(snap.text, "Top button");
    const refused = await tool("browser_click", { ref: topRef });
    check(!refused.ok && refused.text.includes("handed to the user"), "a page-changing tool is refused on a handed-off tab", refused.text);
    check((await tool("browser_snapshot")).ok, "reading a handed-off tab still works");
    const handedTitle = await titleOf(fixtureTab);
    check(handedTitle.startsWith("\u{1F7E1} "), "a handed-off tab shows the yellow mark, and a read keeps it", handedTitle);
    const back = await tool("browser_takeover");
    check(back.ok, "the tab can be taken back", back.text);
    const afterBack = await tool("browser_click", { ref: topRef });
    const outAfterBack = afterBack.ok ? await read("document.getElementById('out').textContent") : "";
    check(afterBack.ok && outAfterBack.includes("top clicked"), "after takeover the click works", `${afterBack.text} | out=${outAfterBack}`);

    const scriptDir = mkdtempSync(join(tmpdir(), "pbh-e2e-script-"));
    const scriptPath = join(scriptDir, "steps.js");
    writeFileSync(scriptPath, `
      const s = await page.snapshot({ scope: "viewport" });
      const title = await page.evaluate(() => document.title);
      return { sawTop: s.includes("Top button"), title };
    `);
    const scripted = await tool("browser_run_script", { path: scriptPath });
    rmSync(scriptDir, { recursive: true, force: true });
    check(scripted.ok && scripted.text.includes('"sawTop": true') && scripted.text.includes("Fixture"), "a script drives the page through the page handle", scripted.text);

    const finished = await tool("browser_finish", { keep: [{ tab: fixtureTab, as: "deliverable" }] });
    check(finished.ok && /closed [1-9]/.test(finished.text), "browser_finish closes the tabs not kept", finished.text);
    const listed: unknown = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const ids = Array.isArray(listed) ? listed.map((t: unknown) => (typeof t === "object" && t !== null && "id" in t ? String(t.id) : "")) : [];
    check(ids.includes(fixtureTab) && (popId === undefined || !ids.some((id) => id.startsWith(popId.toUpperCase()) || id.startsWith(popId))),
      "the kept tab is still open and the popup is gone");
    check(client.ownership().list().length === 0, "nothing is owned after finish");

    // bin/pbh as another agent would run it: its own process and namespace, the same daemon.
    const agentDir = mkdtempSync(join(tmpdir(), "pbh-e2e-agent-"));
    const pbh = (args: ReadonlyArray<string>, input = ""): Promise<{ code: number | null; out: string }> =>
      new Promise((resolve) => {
        const child = spawn(join(ROOT, "bin", "pbh"), [...args], {
          env: { ...process.env, PBH_SOCKET: socketPath, BU_CDP_WS: endpoint, PI_CODING_AGENT_DIR: agentDir },
          cwd: agentDir,
        });
        let out = "";
        child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
        child.stderr.on("data", (d: Buffer) => { out += d.toString(); });
        child.on("close", (code) => {
          resolve({ code, out });
        });
        child.stdin.end(input);
      });
    const cliRun = await pbh(["run"], `const t = await browser.newTab(${JSON.stringify(`${origin}/`)});
      await t.waitFor({ text: "Top button" });
      const s = await t.snapshot();
      return s.includes("Inner button") ? "cli saw the iframe" : s;`);
    check(cliRun.code === 0 && cliRun.out.includes("cli saw the iframe"), "pbh run drives the browser through the daemon", cliRun.out);
    const cliAgain = await pbh(["run"], "return (await browser.tabs()).length;");
    check(cliAgain.code === 0 && cliAgain.out.trim() === "1", "pbh keeps the session's tab between runs", cliAgain.out);
    const cliFinish = await pbh(["finish"]);
    check(cliFinish.code === 0 && cliFinish.out.includes("closed 1 tab"), "pbh finish closes the session's tabs", cliFinish.out);

    // status only reads: it must not open a tab for a session that has none.
    const statusRun = await pbh(["status", "--session", "e2e-status"]);
    const statusFile = join(agentDir, "browser-harness-cli", "pbh-e2e-status.json");
    const statusOwned = existsSync(statusFile) ? readFileSync(statusFile, "utf8") : "";
    check(statusRun.code === 0 && statusRun.out.includes("Tabs: none") && !statusOwned.includes('"ownedTargetIds":["'),
      "pbh status opens no tab", `${statusRun.out}${statusOwned}`);

    // A handoff outlives finish and the process: a later run sees it, is refused, takes the tab back, and acts.
    const handRun = await pbh(["run"], `const t = await browser.newTab(${JSON.stringify(`${origin}/`)});
      await t.waitFor({ text: "Top button" });
      await browser.call("browser_handoff", { reason: "e2e sign in" });
      return "handed";`);
    check(handRun.code === 0 && handRun.out.includes("handed"), "pbh hands a tab to the user", handRun.out);
    const handFinish = await pbh(["finish"]);
    check(handFinish.code === 0 && handFinish.out.includes("closed 0 tabs") && handFinish.out.includes("still in this session"),
      "finish leaves a handed-off tab open and in the session", handFinish.out);
    const takeRun = await pbh(["run"], `const [t] = await browser.tabs();
      if (t === undefined || t.handoff !== "e2e sign in") return "lost the handoff: " + JSON.stringify(t);
      let refused = false;
      try { await browser.page(t.id).evaluate("document.title = 'changed'"); } catch { refused = true; }
      if (!refused) return "a write reached the handed-off tab";
      await browser.call("browser_takeover", { tab: t.id });
      await browser.page(t.id).evaluate("document.getElementById('out').textContent = 'resumed'");
      return await browser.page(t.id).evaluate(() => document.getElementById("out").textContent);`);
    check(takeRun.code === 0 && takeRun.out.trim() === "resumed", "a later run takes the handed-off tab back and acts on it", takeRun.out);
    const takeFinish = await pbh(["finish"]);
    check(takeFinish.code === 0 && takeFinish.out.includes("closed 1 tab"), "after takeover, finish closes the tab", takeFinish.out);
    rmSync(agentDir, { recursive: true, force: true });

    if (WINDOWED) {
      const frontAfter = await frontApp();
      check(!/Chrome/i.test(frontAfter) || /Chrome/i.test(frontBefore), `the front app did not change to Chrome (before: ${frontBefore}, after: ${frontAfter})`);
    }
    await client.stop();
  } finally {
    if (wsUrl !== undefined) {
      // Browser.close shuts the throwaway instance whichever way it was launched.
      try {
        const ws = new WebSocket(wsUrl);
        await new Promise<void>((resolve) => {
          ws.onopen = () => {
            ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
            setTimeout(resolve, 300);
          };
          ws.onerror = () => {
            resolve();
          };
        });
      } catch {
        // Already gone.
      }
    }
    chrome.kill();
    await daemon?.stop();
    server.close();
    await sleep(500);
    rmSync(udd, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed === 0) {
    mkdirSync(dirname(CACHE), { recursive: true });
    writeFileSync(CACHE, JSON.stringify({ fingerprint: print, at: new Date().toISOString() }));
  } else {
    process.exitCode = 1;
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
