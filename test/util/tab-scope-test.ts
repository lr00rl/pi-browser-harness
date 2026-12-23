import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Type } from "typebox";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import "../../src/registry";
import { err, ok } from "../../src/util/result";
import { cdpError } from "../../src/cdp/errors";
import { defineBrowserTool, lookupBrowserTool } from "../../src/util/tool";
import { cdpCall } from "../../src/domains/cdp-call";
import { createFakeClient, evaluated } from "../domains/fake-client";
import { fakeCtx } from "../helpers/fake-pi";

const errResult = (kind: "session_not_found", message: string) => err(cdpError(kind, message));

// Two owned tabs, t1 (attached first, session s1) and t2 (attached on demand, session s2).
const twoTabs = (extra: Readonly<Record<string, unknown>> = {}) =>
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
      ...extra,
    },
  });

// A page tool that reports which tab it ran against and sends one page-level command.
const probeTool = defineBrowserTool({
  name: "test_tab_probe",
  label: "probe",
  description: "probe",
  promptSnippet: "probe",
  promptGuidelines: [],
  parameters: Type.Object({ note: Type.Optional(Type.String()) }),
  concurrency: "parallel",
  page: "read",
  ensureAlive: false,
  async handler(_args, { client }) {
    const sent = await cdpCall(client, "Runtime.evaluate", { expression: "1" });
    if (!sent.success) return sent;
    return ok({ text: client.current()?.targetId ?? "none" });
  },
});

const invokeCtx = { signal: undefined, extensionCtx: fakeCtx().ctx };

// The same probe in the serialized lane, as a page-changing tool would be.
const serialProbeTool = defineBrowserTool({
  name: "test_tab_probe_serial",
  label: "probe",
  description: "probe",
  promptSnippet: "probe",
  promptGuidelines: [],
  parameters: Type.Object({}),
  concurrency: "serialized",
  page: "write",
  ensureAlive: false,
  async handler(_args, { client }) {
    const sent = await cdpCall(client, "Runtime.evaluate", { expression: "1" });
    if (!sent.success) return sent;
    return ok({ text: client.current()?.targetId ?? "none" });
  },
});

describe("per-call tab targeting", () => {
  it("runs a page tool against the named tab and leaves the current tab alone", async () => {
    const fake = await twoTabs();
    const r = await probeTool.invoke(fake.client, { tab: "aaaaaaaa" }, invokeCtx);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.equal(r.data.text, "aaaaaaaa22222222");
    const evals = fake.callsTo("Runtime.evaluate");
    assert.equal(evals.at(-1)?.sessionId, "s2", "the command went to the named tab's session");
    assert.equal(fake.client.current()?.targetId, "t1", "the shared current tab did not move");
  });

  it("without `tab` the tool acts on the current tab", async () => {
    const fake = await twoTabs();
    const r = await probeTool.invoke(fake.client, {}, invokeCtx);
    assert.ok(r.success);
    assert.equal(r.data.text, "t1");
    assert.equal(fake.callsTo("Runtime.evaluate").at(-1)?.sessionId, "s1");
  });

  it("refuses a tab this session neither owns nor borrowed", async () => {
    const fake = await twoTabs();
    const r = await probeTool.invoke(fake.client, { tab: "ffffffffffffffff" }, invokeCtx);
    assert.ok(!r.success);
    assert.equal(r.error.kind, "invalid_state");
    assert.equal(fake.callsTo("Target.attachToTarget").length, 0, "nothing was attached for a refused id");
  });

  it("accepts a borrowed tab by its exact id", async () => {
    const fake = await twoTabs();
    fake.ownership.borrow("bbbbbbbb33333333");
    const r = await probeTool.invoke(fake.client, { tab: "bbbbbbbb33333333" }, invokeCtx);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.equal(r.data.text, "bbbbbbbb33333333");
  });

  it("keeps concurrent scoped calls on their own tabs", async () => {
    const fake = await twoTabs();
    const [a, b] = await Promise.all([
      probeTool.invoke(fake.client, { tab: "aaaaaaaa22222222" }, invokeCtx),
      probeTool.invoke(fake.client, {}, invokeCtx),
    ]);
    assert.ok(a.success && b.success);
    assert.equal(a.data.text, "aaaaaaaa22222222");
    assert.equal(b.data.text, "t1");
  });

  it("validates untrusted arguments before running", async () => {
    const fake = await twoTabs();
    const r = await probeTool.invoke(fake.client, { note: 42 }, invokeCtx);
    assert.ok(!r.success);
    assert.equal(r.error.kind, "invalid_args");
    assert.equal(fake.callsTo("Runtime.evaluate").length, 0);
  });

  it("re-attaches a named tab once when Chrome dropped its CDP session, preserving current()", async () => {
    const fake = await twoTabs({
      "Runtime.evaluate": [
        evaluated(1),
        errResult("session_not_found", "Session with given id not found"),
        evaluated(1),
      ],
    });
    // First call attaches t2 as s2.
    const first = await probeTool.invoke(fake.client, { tab: "aaaaaaaa" }, invokeCtx);
    assert.ok(first.success);
    // Second call hits session_not_found on s2, transparently re-attaches t2 as s3, and succeeds!
    const second = await probeTool.invoke(fake.client, { tab: "aaaaaaaa" }, invokeCtx);
    assert.ok(second.success, second.success ? "" : second.error.message);
    assert.equal(second.data.text, "aaaaaaaa22222222");
    assert.deepEqual(
      fake.callsTo("Runtime.evaluate").map((c) => c.sessionId),
      ["s2", "s2", "s3"],
    );
    assert.deepEqual(fake.client.current(), { targetId: "t1", sessionId: "s1" });
  });

  it("adds `tab` to the schema pi sees for page tools only", async () => {
    const fake = await createFakeClient();
    const schemas = new Map<string, string>();
    const pi: Pick<ExtensionAPI, "registerTool"> = {
      registerTool: (t) => {
        schemas.set(t.name, JSON.stringify(t.parameters));
      },
    };
    const pageTool = lookupBrowserTool("browser_click");
    const plainTool = lookupBrowserTool("browser_list_tabs");
    assert.ok(pageTool !== undefined && plainTool !== undefined, "built-in tools are defined once their modules load");
    pageTool.register(pi, fake.client);
    plainTool.register(pi, fake.client);
    assert.match(schemas.get("browser_click") ?? "", /"tab"/);
    assert.doesNotMatch(schemas.get("browser_list_tabs") ?? "", /"tab"/);
  });
});

describe("action receipts", () => {
  const OPENED = "dddddddd55555555";
  // A page-changing tool whose action opens a tab (adopted as owned, as the session does for a popup).
  const popupTool = defineBrowserTool({
    name: "test_popup_action",
    label: "popup",
    description: "popup",
    promptSnippet: "popup",
    promptGuidelines: [],
    parameters: Type.Object({}),
    concurrency: "serialized",
    page: "write",
    ensureAlive: false,
    handler(_args, { client }) {
      client.ownership().add(OPENED);
      return Promise.resolve(ok({ text: "did it" }));
    },
  });

  it("names a tab the action opened", async () => {
    const fake = await createFakeClient({
      canned: { "Target.getTargetInfo": ok({ targetInfo: { targetId: OPENED, type: "page", title: "pop", url: "https://pop.test/" } }) },
    });
    const r = await popupTool.invoke(fake.client, {}, invokeCtx);
    assert.ok(r.success);
    assert.match(r.data.text, /Opened tab dddddddd https:\/\/pop\.test\//);
  });

  it("reports a JavaScript dialog left open on the page", async () => {
    const fake = await createFakeClient({
      canned: { "Target.getTargetInfo": ok({ targetInfo: { targetId: OPENED, type: "page", title: "", url: "about:blank" } }) },
    });
    fake.emit({ method: "Page.javascriptDialogOpening", sessionId: "s1", params: { type: "confirm", message: "Leave?", url: "https://one.test/", hasBrowserHandler: false } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const r = await popupTool.invoke(fake.client, {}, invokeCtx);
    assert.ok(r.success);
    assert.match(r.data.text, /JavaScript confirm dialog is open on this tab: "Leave\?"/);
    assert.notEqual(fake.client.takeDialog(), null, "the receipt only peeks; the dialog is still pending");
  });

  it("adds nothing to read-only tools", async () => {
    const fake = await twoTabs();
    const r = await probeTool.invoke(fake.client, {}, invokeCtx);
    assert.ok(r.success);
    assert.doesNotMatch(r.data.text, /Opened tab|dialog/);
  });

  it("re-checks control of the named tab after waiting for the serialized lane", async () => {
    const fake = await twoTabs();
    const release = await fake.client.mutationMutex().acquire();
    const pending = serialProbeTool.invoke(fake.client, { tab: "aaaaaaaa" }, invokeCtx);
    // A browser_finish ahead in the lane releases the tab (kept as a result); it is the user's page now.
    fake.ownership.remove("aaaaaaaa22222222");
    release();
    const r = await pending;
    assert.ok(!r.success, "the queued call must not act on a tab the session no longer controls");
    assert.equal(fake.callsTo("Runtime.evaluate").filter((c) => c.sessionId === "s2").length, 0);
  });

  it("browser_navigate with `tab` navigates that tab in place even when no tab has a real page yet", async () => {
    const fake = await twoTabs({ "Page.navigate": ok({ frameId: "f1" }) });
    const opened: string[] = [];
    const client = {
      ...fake.client,
      listTabs: () => Promise.resolve(ok([])),
      newTab: (url?: string) => {
        opened.push(url ?? "");
        return Promise.resolve(ok("t9"));
      },
      pageInfo: () => Promise.resolve(ok({ kind: "page" as const, url: "https://x.test/", title: "x", width: 1, height: 1, scrollX: 0, scrollY: 0, pageWidth: 1, pageHeight: 1 })),
    };
    const navigate = lookupBrowserTool("browser_navigate");
    assert.ok(navigate);
    const r = await navigate.invoke(client, { url: "https://x.test/", tab: "aaaaaaaa" }, invokeCtx);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.deepEqual(opened, [], "no second tab was opened");
    assert.equal(fake.callsTo("Page.navigate").at(-1)?.sessionId, "s2", "the named tab navigated");
  });
});

