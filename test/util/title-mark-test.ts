import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { Type } from "typebox";
import "../../src/registry";
import { ok } from "../../src/util/result";
import type { BrowserClient } from "../../src/client";
import { defineBrowserTool } from "../../src/util/tool";
import { cdpCall } from "../../src/domains/cdp-call";
import { HANDOFF_MARK, OWNED_MARK, titleMarkExpression } from "../../src/util/title-mark";
import { createFakeClient, evaluated } from "../domains/fake-client";
import { fakeCtx } from "../helpers/fake-pi";

// Runs a mark expression against a stand-in document and reports the title and how often it was written.
const applyMark = (title: string, mark: string | null): { title: string; writes: number } => {
  let current = title;
  let writes = 0;
  const document = {
    get title() {
      return current;
    },
    set title(v: string) {
      current = v;
      writes++;
    },
  };
  runInNewContext(titleMarkExpression(mark), { document });
  return { title: current, writes };
};

describe("titleMarkExpression", () => {
  it("prefixes, swaps one harness mark for the other, and removes it", () => {
    assert.equal(applyMark("Inbox", OWNED_MARK).title, `${OWNED_MARK}Inbox`);
    assert.equal(applyMark(`${HANDOFF_MARK}Inbox`, OWNED_MARK).title, `${OWNED_MARK}Inbox`);
    assert.equal(applyMark(`${OWNED_MARK}Inbox`, HANDOFF_MARK).title, `${HANDOFF_MARK}Inbox`);
    assert.equal(applyMark(`${OWNED_MARK}Inbox`, null).title, "Inbox");
  });

  it("does not write a title that is already right, so a page watching its title sees nothing", () => {
    assert.equal(applyMark(`${OWNED_MARK}Inbox`, OWNED_MARK).writes, 0);
    assert.equal(applyMark("Inbox", null).writes, 0);
  });
});

// Two owned tabs (t1 current, aaaa… attached on demand) and one tab the user lent.
const tabs = () =>
  createFakeClient({
    ownedTargetIds: ["t1", "aaaaaaaa22222222"],
    canned: {
      "Target.getTargets": ok({
        targetInfos: [
          { targetId: "t1", type: "page", title: "one", url: "https://one.test/" },
          { targetId: "aaaaaaaa22222222", type: "page", title: "two", url: "https://two.test/" },
          { targetId: "bbbbbbbb33333333", type: "page", title: "user", url: "https://user.test/" },
        ],
      }),
      "Target.attachToTarget": [ok({ sessionId: "s1" }), ok({ sessionId: "s2" }), ok({ sessionId: "s3" })],
      "Runtime.evaluate": evaluated(1),
    },
  });

const pageTool = defineBrowserTool({
  name: "test_title_mark_page",
  label: "page",
  description: "page",
  promptSnippet: "page",
  promptGuidelines: [],
  parameters: Type.Object({}),
  concurrency: "parallel",
  page: "read",
  ensureAlive: false,
  async handler(_args, { client }) {
    const sent = await cdpCall(client, "Runtime.evaluate", { expression: "1" });
    return sent.success ? ok({ text: "done" }) : sent;
  },
});

const ctx = { signal: undefined, extensionCtx: fakeCtx().ctx };

// The client with evaluateJs recorded as [the tab current inside the call, the title expression sent].
const recording = async () => {
  const fake = await tabs();
  const marks: Array<[string | undefined, string]> = [];
  const client: BrowserClient = {
    ...fake.client,
    evaluateJs: (expression) => {
      if (expression.includes("document.title")) marks.push([fake.client.current()?.targetId, expression]);
      return Promise.resolve(ok(undefined));
    },
  };
  return { fake, client, marks };
};

describe("title mark after a page call", () => {
  it("puts the working mark back on an owned tab", async () => {
    const { client, marks } = await recording();
    const r = await pageTool.invoke(client, {}, ctx);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.deepEqual(marks, [["t1", titleMarkExpression(OWNED_MARK)]]);
  });

  it("uses the handoff mark on a tab handed to the user, in that tab", async () => {
    const { fake, client, marks } = await recording();
    fake.ownership.handOff("aaaaaaaa22222222", "sign in");
    const r = await pageTool.invoke(client, { tab: "aaaaaaaa" }, ctx);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.deepEqual(marks, [["aaaaaaaa22222222", titleMarkExpression(HANDOFF_MARK)]]);
  });

  it("never touches a borrowed tab's title", async () => {
    const { fake, client, marks } = await recording();
    fake.ownership.borrow("bbbbbbbb33333333");
    const r = await pageTool.invoke(client, { tab: "bbbbbbbb33333333" }, ctx);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.deepEqual(marks, []);
  });
});
