import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { runScriptTool } from "../../src/domains/js";
import { defineBrowserTool } from "../../src/util/tool";
import { ok } from "../../src/util/result";
import { createFakeClient, evaluated, handlerContext } from "./fake-client";
import "../../src/registry";

const T2 = "aaaaaaaa22222222";

// Two owned tabs; t2 attaches on demand with its own session.
const twoTabs = () =>
  createFakeClient({
    ownedTargetIds: ["t1", T2],
    canned: {
      "Target.getTargets": ok({
        targetInfos: [
          { targetId: "t1", type: "page", title: "one", url: "https://one.test/" },
          { targetId: T2, type: "page", title: "two", url: "https://two.test/" },
        ],
      }),
      "Target.attachToTarget": [ok({ sessionId: "s1" }), ok({ sessionId: "s2" })],
      "Runtime.evaluate": evaluated(true),
    },
    evaluate: () => ok(4),
  });

// Echoes the tab it ran against, so a test can see `tab` scoping from inside a script.
defineBrowserTool({
  name: "test_script_echo_tab",
  label: "echo",
  description: "echo",
  promptSnippet: "echo",
  promptGuidelines: [],
  parameters: Type.Object({}),
  concurrency: "parallel",
  page: "read",
  ensureAlive: false,
  handler: (_args, { client }) => Promise.resolve(ok({ text: client.current()?.targetId ?? "none" })),
});

describe("script page and browser handles", () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "bh-script-api-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const run = async (client: Awaited<ReturnType<typeof twoTabs>>["client"], name: string, source: string) => {
    const path = join(dir, name);
    await writeFile(path, source);
    return runScriptTool.handler({ path }, handlerContext(client));
  };

  it("lets a script act on another tab through a bound page, without moving the current tab", async () => {
    const fake = await twoTabs();
    const r = await run(fake.client, "bound.js", `return (await browser.page("${T2.slice(0, 8)}").call("test_script_echo_tab")).text;`);
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.equal(r.data.text, T2);
    assert.equal(fake.client.current()?.targetId, "t1");
  });

  it("hands back page.evaluate's value, not its text", async () => {
    const fake = await twoTabs();
    const r = await run(fake.client, "eval.js", "const v = await page.evaluate((n) => n * 2, 2); return { doubled: v };");
    assert.ok(r.success, r.success ? "" : r.error.message);
    assert.deepEqual(JSON.parse(r.data.text), { doubled: 4 });
  });

  it("page.evaluate sends a callable expression for arrows, functions and method shorthand", async () => {
    const { Script } = await import("node:vm");
    const fake = await twoTabs();
    const r = await run(
      fake.client,
      "shapes.js",
      "await page.evaluate((n) => n * 2, 2);" +
        "await page.evaluate(function named(n) { return n; }, 1);" +
        "await page.evaluate(async (n) => n, 1);" +
        "await page.evaluate({ double(n) { return n * 2; } }.double, 2);" +
        "await page.evaluate({ async later(n) { return n; } }.later, 3);" +
        "return 'done';",
    );
    assert.ok(r.success, r.success ? "" : r.error.message);
    const sent = fake.evaluated.slice(-5);
    assert.equal(sent.length, 5);
    // Compiling (not running) each expression proves it is valid JavaScript the page can call.
    for (const expression of sent) assert.doesNotThrow(() => new Script(expression), expression);
    assert.match(sent[3] ?? "", /Object\.values\(\{ double\(n\)/);
  });

  it("keeps the handoff gate: a script cannot change a tab handed to the user", async () => {
    const fake = await twoTabs();
    fake.ownership.handOff("t1", "sign in");
    const r = await run(fake.client, "gated.js", "await page.evaluate('document.title = 1'); return 'changed';");
    assert.ok(!r.success);
    assert.match(r.error.message, /handed to the user \(sign in\)/);
  });

  it("refuses a tab the session does not control", async () => {
    const fake = await twoTabs();
    const r = await run(fake.client, "foreign.js", 'return (await browser.page("ffffffffffffffff").call("test_script_echo_tab")).text;');
    assert.ok(!r.success);
    assert.match(r.error.message, /not owned by this harness session/);
  });

  it("refuses to start a script from a script", async () => {
    const fake = await twoTabs();
    const r = await run(fake.client, "nested.js", "await browser.call('browser_run_script', { path: '/x.js' }); return 'ran';");
    assert.ok(!r.success);
    assert.match(r.error.message, /cannot start another script/);
  });

  it("rejects a selector where click needs a ref or coordinates", async () => {
    const fake = await twoTabs();
    const r = await run(fake.client, "click.js", "await page.click('button.save'); return 'clicked';");
    assert.ok(!r.success);
    assert.match(r.error.message, /click takes a snapshot ref/);
  });
});
