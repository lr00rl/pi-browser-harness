import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerBackgroundCommand } from "../../src/background";
import { clearPin, readBackgroundMode, readPin, writeBackgroundMode, writePin } from "../../src/profile/store";
import { pinFilePath } from "../../src/profile/paths";
import { neverActivate, setNeverActivate } from "../../src/util/activation";
import { err } from "../../src/util/result";
import { fakeCtx, fakePi } from "../helpers/fake-pi";

const pin = { userDataDir: "/udd", profileDir: "Profile 1", label: "Work", savedAt: new Date(0).toISOString() };

let sandbox: string;
let savedAgentDir: string | undefined;

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), "pi-background-test-"));
  savedAgentDir = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = sandbox;
});

after(() => {
  if (savedAgentDir === undefined) Reflect.deleteProperty(process.env, "PI_CODING_AGENT_DIR");
  else process.env["PI_CODING_AGENT_DIR"] = savedAgentDir;
  rmSync(sandbox, { recursive: true, force: true });
  setNeverActivate(true);
});

// This fork defaults background mode to on; off is the escape hatch.
beforeEach(() => {
  rmSync(pinFilePath(), { force: true });
  setNeverActivate(true);
});

describe("background mode setting on disk", () => {
  test("it is on when nothing has been saved, and for a file written before the setting existed", async () => {
    assert.equal(await readBackgroundMode(), true);
    writeFileSync(pinFilePath(), JSON.stringify({ version: 1, profile: pin }), "utf8");
    assert.equal(await readBackgroundMode(), true);
    assert.deepEqual(await readPin(), pin);
  });

  test("it round-trips, and on is stored by leaving the key out", async () => {
    assert.equal((await writeBackgroundMode(false)).success, true);
    assert.equal(await readBackgroundMode(), false);
    assert.deepEqual(JSON.parse(readFileSync(pinFilePath(), "utf8")), { version: 1, profile: null, background: false });
    assert.equal((await writeBackgroundMode(true)).success, true);
    assert.equal(await readBackgroundMode(), true);
    assert.deepEqual(JSON.parse(readFileSync(pinFilePath(), "utf8")), { version: 1, profile: null });
  });

  test("anything but false reads as on", async () => {
    writeFileSync(pinFilePath(), JSON.stringify({ version: 1, profile: null, background: "no" }), "utf8");
    assert.equal(await readBackgroundMode(), true);
  });

  test("saving it keeps the profile pin, and saving or clearing the pin keeps it", async () => {
    await writePin(pin);
    await writeBackgroundMode(false);
    assert.deepEqual(await readPin(), pin, "turning background mode off dropped the pin");
    await writePin({ ...pin, label: "Other" });
    assert.equal(await readBackgroundMode(), false, "saving a pin turned background mode back on");
    await clearPin();
    assert.equal(await readBackgroundMode(), false, "clearing the pin turned background mode back on");
    assert.equal(await readPin(), null);
  });
});

describe("/browser-background", () => {
  const command = (deps: Parameters<typeof registerBackgroundCommand>[1] = {}) => {
    const pi = fakePi();
    registerBackgroundCommand(pi.pi, deps);
    return pi.command("browser-background");
  };

  test("it is registered with a description", () => {
    assert.ok(command().description);
  });

  test("'on' saves the setting, applies it at once and says what changes", async () => {
    await writeBackgroundMode(false);
    setNeverActivate(false);
    const ctx = fakeCtx({ hasUI: false });
    await command().handler("on", ctx.ctx);
    assert.equal(neverActivate(), true);
    assert.equal(await readBackgroundMode(), true);
    assert.equal(ctx.notices.length, 1);
    assert.match(ctx.notices[0]?.message ?? "", /^Background mode: on/);
    assert.match(ctx.notices[0]?.message ?? "", /never brought forward/);
  });

  test("'off' saves and applies the escape hatch", async () => {
    const ctx = fakeCtx({ hasUI: false });
    await command().handler(" OFF ", ctx.ctx);
    assert.equal(neverActivate(), false);
    assert.equal(await readBackgroundMode(), false);
    assert.match(ctx.notices[0]?.message ?? "", /^Background mode: off/);
    assert.match(ctx.notices[0]?.message ?? "", /brought forward/);
  });

  test("with no argument and a UI the user picks from a list that marks the current choice", async () => {
    const ctx = fakeCtx({ selections: ["  Off: bring a hidden agent tab forward when a tool needs it on screen"] });
    await command().handler("", ctx.ctx);
    assert.deepEqual(ctx.prompts.map((p) => p.title), ["Background mode"]);
    assert.deepEqual(ctx.prompts[0]?.options, [
      "✓ On: never bring the browser forward (default)",
      "  Off: bring a hidden agent tab forward when a tool needs it on screen",
    ]);
    assert.equal(neverActivate(), false);
    assert.equal(await readBackgroundMode(), false);
  });

  test("escaping the list changes nothing", async () => {
    const ctx = fakeCtx({ selections: [undefined] });
    await command().handler("", ctx.ctx);
    assert.equal(neverActivate(), true);
    assert.equal(await readBackgroundMode(), true);
    assert.match(ctx.notices[0]?.message ?? "", /unchanged \(on\)/);
  });

  test("with no argument and no UI it reports the current setting and how to change it", async () => {
    const ctx = fakeCtx({ hasUI: false });
    await command().handler("", ctx.ctx);
    assert.equal(neverActivate(), true);
    assert.match(ctx.notices[0]?.message ?? "", /Background mode is on\. Run \/browser-background on/);
  });

  test("an unknown argument changes nothing and shows the usage", async () => {
    const ctx = fakeCtx({ hasUI: false });
    await command().handler("maybe", ctx.ctx);
    assert.equal(neverActivate(), true);
    assert.equal(await readBackgroundMode(), true);
    assert.match(ctx.notices[0]?.message ?? "", /^Usage: \/browser-background \[on\|off\]/);
  });

  test("a failed save is reported and the running session is left as it was", async () => {
    const ctx = fakeCtx({ hasUI: false });
    await command({ writeBackgroundMode: () => Promise.resolve(err("disk full")) }).handler("off", ctx.ctx);
    assert.equal(neverActivate(), true);
    assert.deepEqual(ctx.notices.map((n) => n.message), ["disk full"]);
  });
});
