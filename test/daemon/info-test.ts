import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeFingerprint } from "../../src/daemon/fingerprint";
import { createCdpBridge } from "../../src/daemon/bridge";
import { DAEMON_INFO_METHOD, isDaemonInfo, type WireEvent, type WireResponse } from "../../src/daemon/protocol";
import { daemonCodeState, describeDaemon, readDaemonInfo } from "../../src/daemon/info-client";
import { createStubTransport } from "../domains/fake-client";
import { err, ok } from "../../src/util/result";
import { cdpError } from "../../src/cdp/errors";

// A little checkout: main.ts -> ./bridge -> ../cdp/types, plus a module nothing imports.
const checkout = (overrides: Record<string, string> = {}): string => {
  const root = mkdtempSync(join(tmpdir(), "fp-"));
  const files: Record<string, string> = {
    "daemon/main.ts": 'import { b } from "./bridge";\nb();\n',
    "daemon/bridge.ts": 'import type { T } from "../cdp/types";\nexport const b = (): T => 1;\n',
    "cdp/types.ts": "export type T = number;\n",
    "domains/click.ts": "export const click = 1;\n",
    ...overrides,
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
};

describe("codeFingerprint", () => {
  it("is the same for the same code in two places, and changes with a module the daemon reaches", () => {
    const a = checkout();
    const b = checkout();
    const c = checkout({ "cdp/types.ts": "export type T = string;\n" });
    try {
      const fa = codeFingerprint(join(a, "daemon/main.ts"));
      assert.equal(fa?.length, 12);
      assert.equal(codeFingerprint(join(b, "daemon/main.ts")), fa);
      assert.notEqual(codeFingerprint(join(c, "daemon/main.ts")), fa);
    } finally {
      for (const d of [a, b, c]) rmSync(d, { recursive: true, force: true });
    }
  });

  it("follows side-effect imports (import \"./x\")", () => {
    const a = checkout({ "daemon/main.ts": 'import "./setup";\n', "daemon/setup.ts": "globalThis.x = 1;\n" });
    const b = checkout({ "daemon/main.ts": 'import "./setup";\n', "daemon/setup.ts": "globalThis.x = 2;\n" });
    try {
      assert.notEqual(codeFingerprint(join(b, "daemon/main.ts")), codeFingerprint(join(a, "daemon/main.ts")));
    } finally {
      for (const d of [a, b]) rmSync(d, { recursive: true, force: true });
    }
  });

  it("ignores modules the daemon does not import", () => {
    const a = checkout();
    const b = checkout({ "domains/click.ts": "export const click = 2;\n" });
    try {
      assert.equal(codeFingerprint(join(b, "daemon/main.ts")), codeFingerprint(join(a, "daemon/main.ts")));
    } finally {
      for (const d of [a, b]) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("Daemon.info", () => {
  it("is answered by the daemon itself, without dialing Chrome", async () => {
    let dials = 0;
    const bridge = createCdpBridge({
      discoverWsUrl: () => {
        dials += 1;
        return Promise.resolve(ok("ws://never.invalid:9"));
      },
      identity: { pid: 4242, startedAt: 1_000, fingerprint: "abcdefabcdef", entry: "/x/src/daemon/main.ts" },
    });
    let answer: WireResponse | WireEvent | undefined;
    await bridge.handleRequest({ type: "request", id: 1, method: DAEMON_INFO_METHOD }, "c1", (_id, msg) => {
      answer = msg;
    });
    assert.equal(dials, 0);
    assert.ok(answer?.type === "response");
    assert.ok(isDaemonInfo(answer.result));
    assert.equal(answer.result.pid, 4242);
    assert.equal(answer.result.fingerprint, "abcdefabcdef");
    assert.notEqual(answer.result.chrome, "open");
    await bridge.stop();
  });

  it("reads as unknown from a daemon too old to answer it", async () => {
    const stub = createStubTransport({
      [DAEMON_INFO_METHOD]: err(cdpError("remote_error", "'Daemon.info' wasn't found")),
    });
    assert.equal(await readDaemonInfo(stub.transport), null);
    assert.equal(daemonCodeState(null, "abcdefabcdef"), "unknown");
    assert.match(describeDaemon(null, "unknown").join("\n"), /predates version reporting/);
  });

  it("tells a stale daemon from a current one", () => {
    const info = { pid: 1, startedAt: 0, fingerprint: "aaaaaaaaaaaa", chrome: "open" };
    assert.equal(daemonCodeState(info, "aaaaaaaaaaaa"), "current");
    assert.equal(daemonCodeState(info, "bbbbbbbbbbbb"), "changed");
    const lines = describeDaemon(info, "changed", 90 * 60_000).join("\n");
    assert.match(lines, /pid 1, up since \d\d:\d\d \(1h 30m\), code changed since it started; run \/browser-restart-daemon/);
    assert.match(lines, /Chrome link: open/);
  });
});

describe("daemon process match for the restart fallback", () => {
  it("matches node or tsx running a checkout's daemon script, and nothing that merely names the path", async () => {
    const { isDaemonCommandLine } = await import("../../src/daemon-admin");
    const script = "/Users/me/src/pi-browser-harness/src/daemon/main.ts";
    assert.equal(isDaemonCommandLine(`/opt/homebrew/bin/node /x/node_modules/tsx/dist/cli.mjs ${script}`), true);
    assert.equal(isDaemonCommandLine(`node /x/tsx/dist/cli.mjs /w/pi-browser-harness.wt/src/daemon/main.ts`), true);
    assert.equal(isDaemonCommandLine(`/usr/local/bin/tsx ${script}`), true);
    assert.equal(isDaemonCommandLine(`less ${script}`), false);
    assert.equal(isDaemonCommandLine(`rg main ${script}`), false);
    assert.equal(isDaemonCommandLine(`node /x/tsx/dist/cli.mjs /other/project/src/daemon/main.ts`), false);
    assert.equal(isDaemonCommandLine(`node --test ${script}.bak`), false);
  });
});

describe("daemon process groups for the restart fallback", () => {
  it("counts a tsx wrapper and its node child as one daemon, and separate checkouts as two", async () => {
    const { daemonProcessGroups } = await import("../../src/daemon-admin");
    const ps = [
      "12167     1 /usr/bin/node /a/node_modules/tsx/dist/cli.mjs /a/pi-browser-harness/src/daemon/main.ts",
      "12168 12167 /usr/bin/node --require /a/tsx/preflight.cjs --import file:///a/tsx/loader.mjs /a/pi-browser-harness/src/daemon/main.ts",
      "  500     1 less /a/pi-browser-harness/src/daemon/main.ts",
      "  900   800 zsh",
    ].join("\n");
    assert.deepEqual(daemonProcessGroups(ps, 1).map((g) => [...g].sort()), [[12167, 12168]]);
    const two = `${ps}\n 7000     1 node /b/tsx/dist/cli.mjs /b/pi-browser-harness.wt/src/daemon/main.ts`;
    assert.equal(daemonProcessGroups(two, 1).length, 2);
    assert.deepEqual(daemonProcessGroups(ps, 12168).map((g) => [...g]), [[12167]], "the calling process is never listed");
  });
});

