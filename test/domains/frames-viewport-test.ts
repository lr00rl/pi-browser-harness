import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ok } from "../../src/util/result";
import { nodesInViewport, readPageTree, type SlimNode } from "../../src/domains/ax-tree";
import { axNode, createFakeClient } from "./fake-client";

// The page: a heading, a button at the top, an iframe (backend 30) and a link far below.
const mainTree = ok({
  nodes: [
    axNode("1", "RootWebArea", "Main", { childIds: ["2", "3", "4", "5"], backendDOMNodeId: 1 }),
    axNode("2", "heading", "Title", { parentId: "1", backendDOMNodeId: 10 }),
    axNode("3", "button", "Top", { parentId: "1", backendDOMNodeId: 20 }),
    axNode("4", "Iframe", "", { parentId: "1", backendDOMNodeId: 30 }),
    axNode("5", "link", "Far below", { parentId: "1", backendDOMNodeId: 40 }),
  ],
});
// The iframe's own document: one button. Its AX node ids repeat the page's, as separate trees may.
const frameTree = ok({
  nodes: [
    axNode("1", "RootWebArea", "Inner", { childIds: ["2"], backendDOMNodeId: 100 }),
    axNode("2", "button", "Inner Button", { parentId: "1", backendDOMNodeId: 110 }),
  ],
});

const find = (nodes: ReadonlyArray<SlimNode>, name: string): SlimNode | undefined => {
  for (const n of nodes) {
    if (n.name === name) return n;
    const hit = find(n.children, name);
    if (hit) return hit;
  }
  return undefined;
};

const pageWithFrame = (frameAx = frameTree) =>
  createFakeClient({
    canned: {
      "Accessibility.getFullAXTree": [mainTree, frameAx],
      "Page.getFrameTree": ok({ frameTree: { frame: { id: "F0", url: "https://a.test/" }, childFrames: [{ frame: { id: "F1", url: "https://a.test/frame" } }] } }),
      "DOM.getFrameOwner": ok({ backendNodeId: 30 }),
      // Document coordinates: the top button and the iframe on screen, the link 2000px down.
      "DOMSnapshot.captureSnapshot": ok({
        documents: [{
          nodes: { backendNodeId: [1, 10, 20, 30, 40] },
          layout: { nodeIndex: [1, 2, 3, 4], bounds: [[8, 8, 200, 20], [8, 40, 60, 20], [300, 100, 300, 150], [8, 2000, 80, 20]] },
        }],
      }),
    },
  });

describe("readPageTree", () => {
  it("grafts a same-process iframe's tree under its <iframe> node", async () => {
    const fake = await pageWithFrame();
    const tree = await readPageTree(fake.client, { interestingOnly: true });
    assert.ok(tree.success, tree.success ? "" : tree.error.message);
    const iframe = tree.data.nodes[0]?.children.find((n) => n.role === "Iframe");
    const frameRoot = iframe?.children[0];
    assert.ok(frameRoot, "the frame's root sits under its iframe");
    assert.equal(frameRoot.name, "Inner");
    assert.equal(frameRoot._frameRoot, true);
    assert.equal(find(tree.data.nodes, "Inner Button")?._backendId, 110, "frame nodes keep their backend ids, so refs resolve");
    assert.equal(tree.data.unreadFrames, 0);
    assert.equal(fake.callsTo("Accessibility.getFullAXTree").at(-1)?.params["frameId"], "F1");
  });

  it("still returns the page when a frame cannot be read, and counts it", async () => {
    const fake = await createFakeClient({
      canned: {
        "Accessibility.getFullAXTree": [mainTree, ok({ nodes: "broken" })],
        "Page.getFrameTree": ok({ frameTree: { frame: { id: "F0", url: "https://a.test/" }, childFrames: [{ frame: { id: "F1", url: "https://a.test/frame" } }] } }),
        "DOM.getFrameOwner": ok({ backendNodeId: 30 }),
      },
    });
    const tree = await readPageTree(fake.client, { interestingOnly: true });
    assert.ok(tree.success);
    assert.equal(tree.data.unreadFrames, 1);
    assert.ok(find(tree.data.nodes, "Top"));
  });
});

describe("nodesInViewport", () => {
  it("keeps what meets the viewport, its ancestors, and the content of an iframe that is on screen", async () => {
    const fake = await pageWithFrame();
    const tree = await readPageTree(fake.client, { interestingOnly: true });
    assert.ok(tree.success);
    const kept = await nodesInViewport(fake.client, tree.data.nodes, { x: 0, y: 0, width: 800, height: 600 });
    assert.ok(kept.success);
    const names = [...kept.data].map((n) => n.name ?? n.role);
    assert.ok(names.includes("Top") && names.includes("Title") && names.includes("Main"));
    assert.ok(names.includes("Inner Button"), "the on-screen iframe's content is kept");
    assert.ok(!names.includes("Far below"), "the link 2000px down is dropped");
  });

  it("follows the scroll position", async () => {
    const fake = await pageWithFrame();
    const tree = await readPageTree(fake.client, { interestingOnly: true });
    assert.ok(tree.success);
    const kept = await nodesInViewport(fake.client, tree.data.nodes, { x: 0, y: 1800, width: 800, height: 600 });
    assert.ok(kept.success);
    const names = [...kept.data].map((n) => n.name ?? n.role);
    assert.ok(names.includes("Far below"));
    assert.ok(!names.includes("Top") && !names.includes("Inner Button"));
  });
});
