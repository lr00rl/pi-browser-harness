import type { AxNodeResult, ResultOf } from "../cdp/commands";
import { type Result, ok } from "../util/result";
import type { ToolErr } from "../util/tool";
import type { BrowserClient } from "../client";
import type { Box } from "./box";
import { cdpCall } from "./cdp-call";
import { elementFunctionSource } from "./page/inject";
import { liveValue as liveValueInPage } from "./page/live-value.page";

export type RawAxNode = AxNodeResult;
type AxValue = NonNullable<RawAxNode["role"]>;

export type SlimNode = {
  role: string;
  name?: string;
  value?: string;
  description?: string;
  state?: string;
  children: SlimNode[];
  _backendId?: number;
  // The root of an iframe's tree grafted into its parent page's tree (readPageTree).
  _frameRoot?: boolean;
  ref?: string;
  box?: Box;
};

export const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "checkbox",
  "radio",
  "combobox",
  "menuitem",
  "tab",
  "switch",
  "slider",
  "searchbox",
  "spinbutton",
]);

// The AX `value` is stale for freshly-typed or controlled inputs, so for these roles the live DOM property is read instead.
export const VALUE_ROLES = new Set([
  "textbox",
  "searchbox",
  "spinbutton",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
]);

const stringOf = (v: AxValue | undefined): string | undefined => {
  const x = v?.value;
  if (typeof x === "string" && x !== "") return x;
  if (typeof x === "number") return String(x);
  return undefined;
};

const collectState = (props: RawAxNode["properties"]): string | undefined => {
  if (!props || props.length === 0) return undefined;
  const flags: string[] = [];
  for (const p of props) {
    const name = p.name;
    if (!name) continue;
    const raw = p.value?.value;
    if (raw === true && (name === "focused" || name === "required" || name === "disabled" || name === "checked" || name === "expanded" || name === "selected" || name === "pressed" || name === "modal")) {
      flags.push(name);
    }
    if (typeof raw === "number" && name === "level") flags.push(`level ${raw}`);
  }
  return flags.length > 0 ? flags.join(", ") : undefined;
};

export const buildTree = (
  rawNodes: ReadonlyArray<RawAxNode>,
  opts: { interestingOnly: boolean; maxNodes: number },
): SlimNode[] => {
  const byId = new Map<string, RawAxNode>();
  for (const n of rawNodes) byId.set(n.nodeId, n);

  const rootIds: string[] = [];
  for (const n of rawNodes) {
    if (!n.parentId || !byId.has(n.parentId)) rootIds.push(n.nodeId);
  }

  let budget = opts.maxNodes;

  const slim = (node: RawAxNode): SlimNode | undefined => {
    if (budget <= 0) return undefined;
    if (opts.interestingOnly && node.ignored) {
      // Chrome often ignores wrapper divs while their descendants remain meaningful, so recurse through an ignored node's children.
      const out: SlimNode[] = [];
      for (const cid of node.childIds ?? []) {
        const child = byId.get(cid);
        if (!child) continue;
        const slimChild = slim(child);
        if (slimChild) out.push(slimChild);
      }
      return out.length > 0 ? { role: "_hoist", children: out } : undefined;
    }
    budget--;
    const role = stringOf(node.role) ?? "unknown";
    const name = stringOf(node.name);
    const value = stringOf(node.value);
    const description = stringOf(node.description);
    const state = collectState(node.properties);
    const children: SlimNode[] = [];
    for (const cid of node.childIds ?? []) {
      const child = byId.get(cid);
      if (!child) continue;
      const slimChild = slim(child);
      if (!slimChild) continue;
      if (slimChild.role === "_hoist") children.push(...slimChild.children);
      else children.push(slimChild);
    }
    const out: SlimNode = { role, children };
    if (name !== undefined) out.name = name;
    if (value !== undefined) out.value = value;
    if (description !== undefined) out.description = description;
    if (state !== undefined) out.state = state;
    if (node.backendDOMNodeId !== undefined) out._backendId = node.backendDOMNodeId;
    return out;
  };

  const result: SlimNode[] = [];
  for (const rid of rootIds) {
    const root = byId.get(rid);
    if (!root) continue;
    const s = slim(root);
    if (!s) continue;
    if (s.role === "_hoist") result.push(...s.children);
    else result.push(s);
  }
  return result;
};

export const countNodes = (nodes: ReadonlyArray<SlimNode>): number => {
  let n = 0;
  for (const node of nodes) n += 1 + countNodes(node.children);
  return n;
};

export const stripInternals = (nodes: ReadonlyArray<SlimNode>): SlimNode[] =>
  nodes.map((n) => {
    const stripped: SlimNode = { ...n, children: stripInternals(n.children) };
    delete stripped._backendId;
    delete stripped._frameRoot;
    return stripped;
  });

// The first `max` nodes in document order, counted the way buildTree's budget counts them. A kept node's ancestors
// come before it, so they are always kept too.
// With `only`, nodes outside it (and so their subtrees) are skipped.
export const firstNodes = (nodes: ReadonlyArray<SlimNode>, max: number, only?: ReadonlySet<SlimNode>): ReadonlySet<SlimNode> => {
  const kept = new Set<SlimNode>();
  const walk = (ns: ReadonlyArray<SlimNode>): void => {
    for (const n of ns) {
      if (kept.size >= max) return;
      if (only !== undefined && !only.has(n)) continue;
      kept.add(n);
      walk(n.children);
    }
  };
  walk(nodes);
  return kept;
};

// A copy of the tree holding only the kept nodes; each node keeps its own fields, refs and boxes included.
export const keepOnly = (nodes: ReadonlyArray<SlimNode>, kept: ReadonlySet<SlimNode>): SlimNode[] =>
  nodes.filter((n) => kept.has(n)).map((n) => ({ ...n, children: keepOnly(n.children, kept) }));

export const collectInteractiveTargets = (
  nodes: ReadonlyArray<SlimNode>,
): Array<{ node: SlimNode; backendId: number }> => {
  const out: Array<{ node: SlimNode; backendId: number }> = [];
  const walk = (ns: ReadonlyArray<SlimNode>): void => {
    for (const n of ns) {
      if (n._backendId !== undefined && INTERACTIVE_ROLES.has(n.role)) {
        out.push({ node: n, backendId: n._backendId });
      }
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
};

const LIVE_VALUE_FN = elementFunctionSource(liveValueInPage);

export const liveValue = async (client: BrowserClient, backendId: number): Promise<string | undefined> => {
  const resolved = await cdpCall(client, "DOM.resolveNode", { backendNodeId: backendId });
  if (!resolved.success) return undefined;
  const objectId = resolved.data.object.objectId;
  if (!objectId) return undefined;
  const r = await cdpCall(client, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: LIVE_VALUE_FN,
    returnByValue: true,
  });
  if (!r.success) return undefined;
  const value = r.data.result.value;
  return typeof value === "string" ? value : undefined;
};

// How many same-process iframes a snapshot reads beyond the page itself; ad-heavy pages can hold dozens.
const MAX_FRAMES = 20;

type FrameTree = ResultOf<"Page.getFrameTree">["frameTree"];

const indexByBackend = (nodes: ReadonlyArray<SlimNode>, into: Map<number, SlimNode>): void => {
  for (const n of nodes) {
    if (n._backendId !== undefined) into.set(n._backendId, n);
    indexByBackend(n.children, into);
  }
};

export type PageTree = {
  readonly nodes: SlimNode[];
  // Same-process frames whose tree could not be read (navigating, detached, or past MAX_FRAMES).
  readonly unreadFrames: number;
};

// The page's accessibility tree with each same-process iframe's own tree grafted under its <iframe> node.
// Accessibility.getFullAXTree stops at frame boundaries, so iframe content (an editor, an embedded form) was missing
// from snapshots. Nodes in such frames live in the page's renderer, so their backend ids resolve on the page session
// and refs to them work like any other. A cross-site iframe is a separate target and stays out (Page.getFrameTree
// does not list it).
export const readPageTree = async (client: BrowserClient, opts: { readonly interestingOnly: boolean }): Promise<Result<PageTree, ToolErr>> => {
  const main = await cdpCall(client, "Accessibility.getFullAXTree", {});
  if (!main.success) return main;
  const nodes = buildTree(main.data.nodes, { interestingOnly: opts.interestingOnly, maxNodes: Number.POSITIVE_INFINITY });
  const tree = await cdpCall(client, "Page.getFrameTree", {});
  // Frames are an addition; a page whose frame tree cannot be read still has its own tree.
  if (!tree.success) return ok({ nodes, unreadFrames: 0 });
  const frames: string[] = [];
  const queue: FrameTree[] = [...(tree.data.frameTree.childFrames ?? [])];
  for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
    frames.push(f.frame.id);
    queue.push(...(f.childFrames ?? []));
  }
  const byBackend = new Map<number, SlimNode>();
  indexByBackend(nodes, byBackend);
  let unreadFrames = Math.max(0, frames.length - MAX_FRAMES);
  // Breadth first, so a frame's host <iframe> is already in the tree when the frame is grafted.
  for (const frameId of frames.slice(0, MAX_FRAMES)) {
    const [ax, owner] = await Promise.all([
      cdpCall(client, "Accessibility.getFullAXTree", { frameId }),
      cdpCall(client, "DOM.getFrameOwner", { frameId }),
    ]);
    if (!ax.success) {
      unreadFrames++;
      continue;
    }
    const sub = buildTree(ax.data.nodes, { interestingOnly: opts.interestingOnly, maxNodes: Number.POSITIVE_INFINITY });
    for (const root of sub) root._frameRoot = true;
    const host = owner.success ? byBackend.get(owner.data.backendNodeId) : undefined;
    if (host !== undefined) host.children.push(...sub);
    else nodes.push(...sub);
    indexByBackend(sub, byBackend);
  }
  return ok({ nodes, unreadFrames });
};

export type Viewport = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

// The nodes whose layout box meets the viewport, plus their ancestors, so a viewport snapshot keeps the outline's
// shape. Bounds come from one DOMSnapshot of the page (document coordinates). A grafted frame is in view when its
// <iframe> is; a frame grafted at the top (its host not found) is kept, since nothing says it is out of view.
export const nodesInViewport = async (
  client: BrowserClient,
  nodes: ReadonlyArray<SlimNode>,
  view: Viewport,
): Promise<Result<ReadonlySet<SlimNode>, ToolErr>> => {
  const snap = await cdpCall(client, "DOMSnapshot.captureSnapshot", { computedStyles: [] });
  if (!snap.success) return snap;
  const rects = new Map<number, ReadonlyArray<number>>();
  const doc = snap.data.documents[0];
  const backendIds = doc?.nodes.backendNodeId ?? [];
  doc?.layout.nodeIndex.forEach((nodeIndex, i) => {
    const backendId = backendIds[nodeIndex];
    const rect = doc.layout.bounds[i];
    if (backendId !== undefined && rect !== undefined && !rects.has(backendId)) rects.set(backendId, rect);
  });
  const meets = (backendId: number | undefined): boolean => {
    const r = backendId !== undefined ? rects.get(backendId) : undefined;
    if (r === undefined) return false;
    const [x = 0, y = 0, w = 0, h = 0] = r;
    return x < view.x + view.width && x + w > view.x && y < view.y + view.height && y + h > view.y;
  };
  const kept = new Set<SlimNode>();
  const visit = (n: SlimNode, frameInView: boolean | undefined): boolean => {
    const own = frameInView ?? meets(n._backendId);
    let any = own;
    for (const c of n.children) {
      if (visit(c, c._frameRoot === true ? own : frameInView)) any = true;
    }
    if (any) kept.add(n);
    return any;
  };
  for (const n of nodes) visit(n, n._frameRoot === true ? true : undefined);
  return ok(kept);
};
