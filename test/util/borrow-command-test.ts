import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerBorrowCommand } from "../../src/borrow";
import { switchTabTool } from "../../src/domains/tabs";
import { readBackgroundMode, readBorrowMode, readPin, writeBackgroundMode, writeBorrowMode, writePin } from "../../src/profile/store";
import { pinFilePath } from "../../src/profile/paths";
import { autoApproveBorrow, setAutoApproveBorrow } from "../../src/util/borrow-mode";
import { ok } from "../../src/util/result";
import { createFakeClient, handlerContext } from "../domains/fake-client";
import { withClient } from "../domains/client-overrides";
import { fakeCtx, fakePi } from "../helpers/fake-pi";

const pin = { userDataDir: "/udd", profileDir: "Default", label: "Dylan", savedAt: new Date(0).toISOString() };

let sandbox: string;
let savedAgentDir: string | undefined;

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), "pi-borrow-test-"));
  savedAgentDir = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = sandbox;
});

after(() => {
  if (savedAgentDir === undefined) Reflect.deleteProperty(process.env, "PI_CODING_AGENT_DIR");
  else process.env["PI_CODING_AGENT_DIR"] = savedAgentDir;
  rmSync(sandbox, { recursive: true, force: true });
  setAutoApproveBorrow(true);
});

beforeEach(() => {
  rmSync(pinFilePath(), { force: true });
  setAutoApproveBorrow(true);
});

describe("borrow mode setting and /browser-borrow", () => {
  test("defaults to auto (true), round-trips cleanly, and preserves profile + background settings", async () => {
    assert.equal(await readBorrowMode(), true);
    await writePin(pin);
    await writeBackgroundMode(false);
    assert.equal((await writeBorrowMode(false)).success, true);
    assert.equal(await readBorrowMode(), false);
    assert.equal(await readBackgroundMode(), false);
    assert.deepEqual(await readPin(), pin);
    assert.deepEqual(JSON.parse(readFileSync(pinFilePath(), "utf8")), {
      version: 1,
      profile: pin,
      background: false,
      autoApproveBorrow: false,
    });

    assert.equal((await writeBorrowMode(true)).success, true);
    assert.equal(await readBorrowMode(), true);
    const raw: unknown = JSON.parse(readFileSync(pinFilePath(), "utf8"));
    assert.deepEqual(raw, { version: 1, profile: pin, background: false });
  });

  test("default auto mode enables headless and UI-free borrowing while keeping privileged pages blocked, and /browser-borrow ask restores prompting", async () => {
    const pi = fakePi();
    registerBorrowCommand(pi.pi);
    const cmd = pi.command("browser-borrow");

    assert.equal(autoApproveBorrow(), true);
    assert.equal(await readBorrowMode(), true);

    const fake = await createFakeClient();
    const switched: string[] = [];
    const client = withClient(fake.client, {
      listTabs: () =>
        Promise.resolve(
          ok([
            { targetId: "u-normal", title: "Docs", url: "https://example.test/docs", owned: false },
            { targetId: "u-chrome", title: "Inspect", url: "chrome://inspect/#remote-debugging", owned: false },
          ]),
        ),
      switchTab: (id) => {
        switched.push(id);
        return Promise.resolve(ok(undefined));
      },
    });

    // Headless context (hasUI: false, e.g. subagent or pbh) succeeds without confirmation prompt!
    const okRes = await switchTabTool.handler(
      { targetId: "u-normal", allowUnowned: true },
      { ...handlerContext(client), extensionCtx: fakeCtx({ hasUI: false }).ctx },
    );
    assert.equal(okRes.success, true);
    assert.deepEqual(switched, ["u-normal"]);
    assert.equal(fake.client.owns("u-normal"), false);
    assert.equal(fake.ownership.isBorrowed("u-normal"), true);

    // Privileged Chrome pages remain strictly blocked even under auto mode.
    const blockedRes = await switchTabTool.handler(
      { targetId: "u-chrome", allowUnowned: true },
      { ...handlerContext(client), extensionCtx: fakeCtx({ hasUI: false }).ctx },
    );
    assert.equal(blockedRes.success, false);
    assert.match(blockedRes.error.message, /privileged Chrome page/);

    // Switching to /browser-borrow ask restores interactive approval requirement.
    await cmd.handler("ask", fakeCtx({ hasUI: false }).ctx);
    assert.equal(autoApproveBorrow(), false);
    assert.equal(await readBorrowMode(), false);
    const askBlocked = await switchTabTool.handler(
      { targetId: "u-normal", allowUnowned: true },
      { ...handlerContext(client), extensionCtx: fakeCtx({ hasUI: false }).ctx },
    );
    assert.equal(askBlocked.success, false);
    assert.match(askBlocked.error.message, /interactive user approval/);
  });
});
