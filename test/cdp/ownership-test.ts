import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createOwnershipRegistry, reconcileOwnership } from "../../src/cdp/ownership";

describe("OwnershipRegistry.onChange", () => {
  test("every subscriber is notified", () => {
    const reg = createOwnershipRegistry();
    let a = 0;
    let b = 0;
    reg.onChange(() => { a++; });
    reg.onChange(() => { b++; });
    reg.add("t1");
    assert.equal(a, 1);
    assert.equal(b, 1);
  });

  test("the returned disposer removes only that subscriber", () => {
    const reg = createOwnershipRegistry();
    let a = 0;
    let b = 0;
    const off = reg.onChange(() => { a++; });
    reg.onChange(() => { b++; });
    off();
    reg.setHarnessWindow("w");
    assert.equal(a, 0);
    assert.equal(b, 1);
  });

  test("a subscriber that unsubscribes during a notification does not break the others", () => {
    const reg = createOwnershipRegistry();
    let later = 0;
    const off = reg.onChange(() => { off(); });
    reg.onChange(() => { later++; });
    reg.add("t1");
    reg.add("t2");
    assert.equal(later, 2);
  });
});

describe("borrowed targets", () => {
  test("borrowed targets stay out of ownership and cannot be re-adopted", () => {
    const reg = createOwnershipRegistry({ ownedTargetIds: ["owned"] });
    reg.borrow("user");
    reg.add("user");
    reg.replaceAll(["owned", "user"]);

    assert.equal(reg.has("user"), false);
    assert.equal(reg.isBorrowed("user"), true);
    assert.deepEqual(reg.borrowedList(), ["user"]);
    assert.deepEqual(reg.list(), ["owned"]);
  });

  test("removing a destroyed borrowed target clears its protection", () => {
    const reg = createOwnershipRegistry();
    reg.borrow("user");
    reg.remove("user");

    assert.equal(reg.isBorrowed("user"), false);
    assert.deepEqual(reg.borrowedList(), []);
  });
});

describe("reconcileOwnership", () => {
  test("drops owned ids that are no longer live and returns the survivors", () => {
    const reg = createOwnershipRegistry({ ownedTargetIds: ["a", "b", "c"] });
    const survivors = reconcileOwnership(reg, new Set(["b", "z"]));
    assert.deepEqual(survivors, ["b"]);
    assert.deepEqual(reg.list(), ["b"]);
  });

  test("clears the harness window when it is dead and keeps it when live", () => {
    const dead = createOwnershipRegistry({ ownedTargetIds: ["a"], harnessWindowTargetId: "a" });
    reconcileOwnership(dead, new Set<string>());
    assert.equal(dead.harnessWindow(), undefined);

    const live = createOwnershipRegistry({ ownedTargetIds: ["a"], harnessWindowTargetId: "a" });
    reconcileOwnership(live, new Set(["a"]));
    assert.equal(live.harnessWindow(), "a");
  });

  test("does not notify when nothing changed", () => {
    const reg = createOwnershipRegistry({ ownedTargetIds: ["a"], harnessWindowTargetId: "a" });
    let notified = 0;
    reg.onChange(() => { notified++; });
    reconcileOwnership(reg, new Set(["a", "b"]));
    assert.equal(notified, 0);
  });
});

describe("OwnershipRegistry handoffs", () => {
  test("restores handoffs for owned tabs only, and persists only owned ones", () => {
    const reg = createOwnershipRegistry({ ownedTargetIds: ["t1"], handedOff: { t1: "sign in", gone: "stale" } });
    assert.equal(reg.handoffReason("t1"), "sign in");
    assert.equal(reg.handoffReason("gone"), undefined, "a handoff for a tab no longer owned is dropped");
    reg.borrow("u1");
    reg.handOff("u1", "approve");
    assert.deepEqual(reg.persistedHandoffs(), { t1: "sign in" }, "borrowed tabs are never persisted");
  });

  test("handing off and taking back notify subscribers, so the session saves them", () => {
    const reg = createOwnershipRegistry({ ownedTargetIds: ["t1"] });
    let notified = 0;
    reg.onChange(() => { notified++; });
    reg.handOff("t1", "sign in");
    reg.handOff("t1", "sign in");
    assert.equal(notified, 1, "the same handoff twice is one change");
    reg.takeBack("t1");
    reg.takeBack("t1");
    assert.equal(notified, 2);
  });

  test("removing a tab forgets its handoff", () => {
    const reg = createOwnershipRegistry({ ownedTargetIds: ["t1"], handedOff: { t1: "sign in" } });
    reg.remove("t1");
    assert.deepEqual(reg.persistedHandoffs(), {});
  });
});
