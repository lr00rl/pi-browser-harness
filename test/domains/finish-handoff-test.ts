import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ok } from "../../src/util/result";
import type { BrowserClient } from "../../src/client";
import { finishTool, handoffTool, takeoverTool } from "../../src/domains/tabs";
import { snapshotTool } from "../../src/domains/snapshot";
import { clickTool } from "../../src/domains/click";
import { createFakeClient, evaluated } from "./fake-client";
import { fakeCtx } from "../helpers/fake-pi";

const T1 = "t1";
const T2 = "aaaaaaaa22222222";
const T3 = "cccccccc44444444";
const USER = "bbbbbbbb33333333";

const listing = ok({
  targetInfos: [
    { targetId: T1, type: "page", title: "one", url: "https://one.test/" },
    { targetId: T2, type: "page", title: "two", url: "https://two.test/" },
    { targetId: T3, type: "page", title: "three", url: "https://three.test/" },
    { targetId: USER, type: "page", title: "user", url: "https://user.test/" },
  ],
});

// Three owned tabs and one the user lent; closeTab records what it closed and drops it, as the real client does.
const setup = async (): Promise<{ client: BrowserClient; closed: string[]; fake: Awaited<ReturnType<typeof createFakeClient>> }> => {
  const fake = await createFakeClient({
    ownedTargetIds: [T1, T2, T3],
    canned: {
      "Target.getTargets": listing,
      "Target.getTargetInfo": ok({ targetInfo: { targetId: T1, type: "page", title: "one", url: "https://one.test/" } }),
      "Runtime.evaluate": evaluated(true),
    },
  });
  fake.ownership.borrow(USER);
  const closed: string[] = [];
  const client: BrowserClient = {
    ...fake.client,
    closeTab: (id) => {
      closed.push(id);
      fake.ownership.remove(id);
      return Promise.resolve(ok(undefined));
    },
  };
  return { client, closed, fake };
};

const ctx = { signal: undefined, extensionCtx: fakeCtx().ctx };

describe("browser_finish", () => {
  it("closes every owned tab not kept, and releases kept and borrowed tabs without closing them", async () => {
    const { client, closed, fake } = await setup();
    const r = await finishTool.invoke(client, { keep: [{ tab: "aaaaaaaa", as: "deliverable" }] }, ctx);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.deepEqual(closed.sort(), [T1, T3].sort());
    assert.equal(fake.ownership.has(T2), false, "the kept tab is released, so shutdown will not close it");
    assert.equal(fake.ownership.isBorrowed(USER), false, "the borrowed tab is released");
    assert.ok(!closed.includes(USER) && !closed.includes(T2));
    assert.match(r.data.text, /closed 2 tabs/);
    assert.match(r.data.text, /two\.test.*result/);
  });

  it("checks every kept id before closing anything", async () => {
    const { client, closed } = await setup();
    const r = await finishTool.invoke(client, { keep: [{ tab: "ffffffffffffffff", as: "handoff" }] }, ctx);
    assert.ok(!r.success);
    assert.deepEqual(closed, []);
  });

  it("leaves a handed-off tab open even when it is not listed", async () => {
    const { client, closed, fake } = await setup();
    fake.ownership.handOff(T3, "sign in");
    const r = await finishTool.invoke(client, {}, ctx);
    assert.ok(r.success);
    assert.deepEqual(closed.sort(), [T1, T2].sort());
    assert.match(r.data.text, /waiting for the user: sign in/);
    assert.equal(fake.ownership.handoffReason(T3), undefined, "released tabs are forgotten entirely");
  });
});

describe("browser_handoff and browser_takeover", () => {
  it("refuses page-changing tools on a handed-off tab, allows reads, and lifts the block on takeover", async () => {
    const { client, fake } = await setup();
    const handed = await handoffTool.invoke(client, { reason: "solve the CAPTCHA" }, ctx);
    assert.ok(handed.success, handed.success ? "" : handed.error.message);
    assert.equal(fake.ownership.handoffReason(T1), "solve the CAPTCHA");

    const click = await clickTool.invoke(client, { x: 1, y: 1 }, ctx);
    assert.ok(!click.success);
    assert.match(click.error.message, /handed to the user \(solve the CAPTCHA\)/);
    assert.equal(fake.callsTo("Input.dispatchMouseEvent").length, 0, "no input reached the page");

    // A read is not blocked by the gate (it may still fail for an unrelated reason in this fake).
    const snap = await snapshotTool.invoke(client, {}, ctx);
    assert.ok(snap.success || !snap.error.message.includes("handed to the user"));

    const back = await takeoverTool.invoke(client, {}, ctx);
    assert.ok(back.success, back.success ? "" : back.error.message);
    assert.equal(fake.ownership.handoffReason(T1), undefined);
  });

  it("applies the gate to a tab named with `tab`, not just the current one", async () => {
    const { client, fake } = await setup();
    fake.ownership.handOff(T2, "approve the payment");
    const click = await clickTool.invoke(client, { x: 1, y: 1, tab: T2 }, ctx);
    assert.ok(!click.success);
    assert.match(click.error.message, /approve the payment/);
  });

  it("asks which tab to take back when several wait for the user", async () => {
    const { client, fake } = await setup();
    fake.ownership.handOff(T2, "a");
    fake.ownership.handOff(T3, "b");
    const r = await takeoverTool.invoke(client, {}, ctx);
    assert.ok(!r.success);
    assert.match(r.error.message, /Several tabs/);
  });
});

describe("task-named tab groups", () => {
  it("titles the session's group after the task, keeping the session id", async () => {
    const { taskGroupTitle } = await import("../../src/cdp/tab-group");
    assert.equal(taskGroupTitle("compare laptop prices", "pi · myrepo · 9f3a"), "pi · compare laptop prices · 9f3a");
    assert.equal(taskGroupTitle("  a   very long task name that goes on and on ", "pi · x · 1234"), "pi · a very long task name t… · 1234");
    assert.equal(taskGroupTitle("lookup", undefined), "pi · lookup");
  });

  it("names the group before the first grouped tab opens", async () => {
    const { newTabTool } = await import("../../src/domains/tabs");
    const fake = await createFakeClient();
    let title: string | undefined = "pi · repo · ab12";
    const client: BrowserClient = {
      ...fake.client,
      tabGroupTitle: () => title,
      setTabGroupTitle: (t) => {
        title = t;
      },
      newTab: () => Promise.resolve(ok("t9")),
    };
    const r = await newTabTool.invoke(client, { task: "file expenses" }, ctx);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.equal(title, "pi · file expenses · ab12");
  });
});
