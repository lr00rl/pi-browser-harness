import { isRecord } from "./guards";
import { Type, type TSchema, type Static } from "typebox";
import { Compile } from "typebox/compile";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ToolDefinition,
  ToolRenderResultOptions,
} from "@mariozechner/pi-coding-agent";
import { type Component, Text } from "@mariozechner/pi-tui";
import { daemonSocketMayExist } from "../daemon/spawn";
import type { BrowserClient } from "../client";
import { type Result, err, ok } from "./result";
import { type ToolForeground, showTabIfHidden } from "./foreground";
import { resolveControlledTargetId } from "../domains/tab-resolve";
import { HANDOFF_MARK, OWNED_MARK, titleMarkExpression } from "./title-mark";

// Details are stored by pi as JSON and handed back on replay, so a renderer only ever reads them.
export type DeepReadonly<T> = T extends ReadonlyArray<infer U>
  ? ReadonlyArray<DeepReadonly<U>>
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

// pi serializes details to JSON, so a Map, a function or an undefined-valued key would be silently lost or
// mangled on replay; the untyped contract admits only what survives the round trip.
export type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | JsonObject;
export type JsonObject = { readonly [key: string]: JsonValue };

const isJsonValue = (v: unknown): v is JsonValue => {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return true;
  if (Array.isArray(v)) return v.every(isJsonValue);
  if (typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return false;
  return Object.values(v).every(isJsonValue);
};

export const isJsonObject = (v: unknown): v is JsonObject => isRecord(v) && isJsonValue(v);

// A tool that declares no `details` schema may still attach any JSON object for logs; its renderer (if any)
// sees that object untyped, or undefined when the handler attached nothing.
export const UntypedDetailsSchema = Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Undefined()]);
export type UntypedDetailsSchema = typeof UntypedDetailsSchema;
export type UntypedDetails = JsonObject | undefined;

// The value type a details schema describes, as the handler produces it and the renderer reads it back.
export type DetailsOf<D extends TSchema> = D extends UntypedDetailsSchema ? UntypedDetails : DeepReadonly<Static<D>>;

export type ToolOk<T = UntypedDetails> = {
  readonly text: string;
  readonly details?: T;
};

export type ToolErrKind =
  | "not_connected"
  | "cdp_error"
  | "timeout"
  | "invalid_state"
  | "invalid_args"
  | "io_error"
  | "internal";

export type ToolErr = {
  readonly kind: ToolErrKind;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

// The part of pi's ExtensionContext a tool may use. pi passes its full context, which satisfies this; a host that is
// not pi (bin/pbh) builds one without casting.
export type ToolHost = Pick<ExtensionContext, "hasUI" | "cwd"> & {
  readonly ui: Pick<ExtensionContext["ui"], "notify" | "confirm" | "select">;
  readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId">;
};
export type HandlerContext<T = UntypedDetails> = {
  readonly client: BrowserClient;
  readonly signal: AbortSignal | undefined;
  readonly onUpdate: (update: ToolOk<T>) => void;
  readonly extensionCtx: ToolHost;
};

export type ToolHandler<S extends TSchema, T = UntypedDetails> = (
  args: Static<S>,
  ctx: HandlerContext<T>,
) => Promise<Result<ToolOk<T>, ToolErr>>;

export type ToolConcurrency = "serialized" | "parallel";

// How pi offers a tool to the model. Empty: declared in every request. With `exposure: "codemode"` the declaration
// stays out of the request and codemode scripts call the tool, finding it through its namespace.
export type ToolPlacement = {
  readonly exposure?: "codemode";
  readonly namespace?: { readonly name: string; readonly description: string; readonly instructions: string };
};

// What a tool does to the one tab it acts on: "read" only observes the page, "write" can change it.
export type PageMode = "read" | "write";

// S types the arguments, D the structured details the handler attaches to a successful result. pi persists
// details and hands them back to renderResult on replay; declaring D lets the tool read them back typed, after
// the contract has validated them against the schema. A tool with no details leaves D at its default.
export type BrowserToolDefinition<S extends TSchema, D extends TSchema = UntypedDetailsSchema> = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly promptSnippet: string;
  readonly promptGuidelines: ReadonlyArray<string>;
  readonly parameters: S;
  readonly details?: D;
  readonly handler: ToolHandler<S, DetailsOf<D>>;
  readonly renderCall?: (args: Static<S>, theme: Theme) => Component;
  readonly renderResult?: (result: AgentToolResult<DetailsOf<D>>, expanded: boolean, theme: Theme) => Component;
  readonly concurrency: ToolConcurrency;
  // false: no connection check. "connection": an open connection, without attaching to or opening a tab (a tool that
  // only closes or lists tabs would otherwise open a blank one when none is left). Default: a live current tab.
  readonly ensureAlive?: boolean | "connection";
  // Set when the tool needs the tab on screen. In background mode a hidden tab is brought forward before the
  // handler runs; otherwise it has no effect. See ./foreground.ts.
  readonly foreground?: ToolForeground;
  // Set when the tool acts on one tab's page. Such a tool also takes an optional `tab` argument and then runs against
  // that tab, leaving the session's current tab alone, so two agents sharing a session can each address their own tab.
  readonly page?: PageMode;
};

// The schema-erased view of a tool. Everything that depends on S or D (handler, renderers, the details
// validator) stays closed over inside `register`, which was built while they were still bound, so no cast is
// needed to hold tools of different schemas in one list.
export type BrowserTool = Pick<
  BrowserToolDefinition<TSchema>,
  "name" | "label" | "description" | "promptSnippet" | "promptGuidelines" | "concurrency" | "ensureAlive" | "foreground" | "page"
> & {
  readonly register: (pi: Pick<ExtensionAPI, "registerTool">, client: BrowserClient, placement?: ToolPlacement) => void;
  // Runs the tool outside pi's tool loop (a browser_run_script page handle, bin/pbh) with the same lane, tab scoping
  // and checks as a model's call. `args` is untrusted and validated against the tool's parameters first.
  readonly invoke: (client: BrowserClient, args: unknown, ctx: InvokeContext) => Promise<Result<ToolOk<unknown>, ToolErr>>;
};

export type InvokeContext = {
  readonly signal: AbortSignal | undefined;
  readonly extensionCtx: ToolHost;
};

// A defined tool is both: tests reach the typed handler and parameters, the registry sees BrowserTool.
export type DefinedBrowserTool<S extends TSchema, D extends TSchema = UntypedDetailsSchema> =
  BrowserToolDefinition<S, D> & BrowserTool;

// pi does not export ToolRenderContext from its index, so it is read off the renderer signature.
type RenderResultContext<S extends TSchema> = Parameters<NonNullable<ToolDefinition<S>["renderResult"]>>[3];

export const renderToolError = (toolName: string, e: ToolErr): string =>
  `${toolName} failed (${e.kind}): ${e.message}`;

// Stored details are whatever the handler attached; the schema (not a marker) is what tells a renderer they
// are usable on replay.
const okResult = <T>(u: ToolOk<T>): AgentToolResult<unknown> => ({
  content: [{ type: "text", text: u.text }],
  details: u.details,
});

const storedText = (result: AgentToolResult<unknown>, fallback: string): string => {
  const first = result.content[0];
  return first?.type === "text" ? first.text : fallback;
};

// Readonly-ness is a compile-time view, so a value the compiled schema accepts is a DetailsOf<D> value. This
// is the one place the predicate is asserted; tools get their details typed through it.
// Compiled once: most tools declare no schema, and compiling the shared fallback per tool is wasted codegen.
const UNTYPED_DETAILS_VALIDATOR = Compile(UntypedDetailsSchema);

const detailsGuard = <D extends TSchema>(schema: D | undefined): ((v: unknown) => v is DetailsOf<D>) => {
  const validator = schema ? Compile(schema) : UNTYPED_DETAILS_VALIDATOR;
  return (v: unknown): v is DetailsOf<D> => validator.Check(v);
};

const notConnected = (message: string): Result<never, ToolErr> =>
  err({ kind: "not_connected", message });

export type CallOutcome = { readonly ok: boolean; readonly error?: string };

// Watches a tool call from outside the tool (the recipe journal). Returns the function that receives the call's
// outcome and may return a note for the end of a successful result, or undefined to skip the call. Errors it throws
// are swallowed by runHandler.
export type CallObserver = (call: {
  readonly name: string;
  readonly concurrency: ToolConcurrency;
  readonly args: unknown;
  readonly client: BrowserClient;
}) => Promise<((outcome: CallOutcome) => Promise<string | undefined>) | undefined>;

let callObserver: CallObserver | undefined;
export const setCallObserver = (o: CallObserver | undefined): void => {
  callObserver = o;
};

const TabParam = Type.Optional(Type.String({
  description:
    "Act on this tab instead of the current one, without switching to it: an owned tab's id or unique 8+ hex prefix, or a borrowed tab's exact id.",
}));

// The tool's parameters plus the optional `tab` of a page tool. The result keeps the tool's static type: `tab` is
// optional, so every value the tool accepted before still fits, and handlers never read it (the wrapper does).
const withTabParam = <S extends TSchema>(schema: S): S => {
  if (!("properties" in schema) || !isRecord(schema.properties)) return schema;
  return { ...schema, properties: { ...schema.properties, tab: TabParam } };
};

const tabArgOf = (args: unknown): string | undefined => {
  const tab = isRecord(args) ? args["tab"] : undefined;
  return typeof tab === "string" && tab !== "" ? tab : undefined;
};

// What a recipe records: the call without `tab`, whose id means nothing when the recipe is replayed later.
const withoutTab = (args: unknown): unknown => {
  if (!isRecord(args) || !("tab" in args)) return args;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (k !== "tab") rest[k] = v;
  return rest;
};

// What a page-changing action set off that its own result does not say: tabs it opened (a popup or target=_blank
// link, adopted as owned because an owned tab opened them) and a JavaScript dialog left open on the page. It reports
// only what is visible right after the action; it does not claim the application did what was intended.
const actionReceipt = async (client: BrowserClient, ownedBefore: ReadonlySet<string>, text: string): Promise<string> => {
  // Target events that arrived during the action are handled on the next turns of the event loop.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const lines: string[] = [];
  for (const id of client.ownership().list()) {
    if (ownedBefore.has(id)) continue;
    const info = await client.session().callBrowser("Target.getTargetInfo", { targetId: id }, { timeoutMs: 2_000 });
    const url = info.success ? ` ${info.data.targetInfo.url}` : "";
    lines.push(`Opened tab ${id.slice(0, 8)}${url} (owned; pass tab:"${id.slice(0, 8)}" to act on it, or browser_switch_tab).`);
  }
  const dialog = client.session().peekDialog();
  if (dialog !== null && !text.includes("dialog")) {
    lines.push(`A JavaScript ${dialog.type} dialog is open on this tab: ${JSON.stringify(dialog.message)}. Handle it with browser_handle_dialog first.`);
  }
  return lines.length === 0 ? "" : `\n\n${lines.join("\n")}`;
};

// A loaded page, a navigation or the page's own script replaces the title and with it the harness's prefix, so it is
// put back after every page call on an owned tab: the user tells agent tabs from their own by it. Borrowed tabs are the
// user's and stay untouched. Cosmetic: a page that does not answer quickly keeps its plain title until the next call.
const TITLE_MARK_TIMEOUT_MS = 1_000;
const remarkTitle = async (client: BrowserClient): Promise<void> => {
  const id = client.current()?.targetId;
  if (id === undefined || !client.owns(id)) return;
  const mark = client.ownership().handoffReason(id) !== undefined ? HANDOFF_MARK : OWNED_MARK;
  await client.evaluateJs(titleMarkExpression(mark), undefined, { timeoutMs: TITLE_MARK_TIMEOUT_MS });
};

// Why a page-changing call may not touch `targetId`: it is handed to the user until browser_takeover.
const handoffRefusal = (client: BrowserClient, targetId: string | undefined): ToolErr | undefined => {
  const reason = targetId !== undefined ? client.ownership().handoffReason(targetId) : undefined;
  if (targetId === undefined || reason === undefined) return undefined;
  return {
    kind: "invalid_state",
    message: `Tab ${targetId} is handed to the user (${reason}). Wait until the user says they are done, then call browser_takeover; reading the page still works.`,
    details: { targetId },
  };
};

// The checks a page call made outside a tool applies (a script's page.evaluate): resolves its `tab` like a tool's,
// and refuses a "write" on a handed-off tab. Ok carries the resolved id, or undefined for the current tab.
export const resolvePageCall = (client: BrowserClient, tab: string | undefined, mode: PageMode): Result<string | undefined, ToolErr> => {
  let target: string | undefined;
  if (tab !== undefined) {
    const resolved = resolveControlledTargetId(client, tab);
    if (!resolved.success) return resolved;
    target = resolved.data;
  }
  const refusal = mode === "write" ? handoffRefusal(client, target ?? client.current()?.targetId) : undefined;
  return refusal === undefined ? ok(target) : err(refusal);
};

const runHandler = async <S extends TSchema, D extends TSchema>(
  def: BrowserToolDefinition<S, D>,
  client: BrowserClient,
  args: Static<S>,
  signal: AbortSignal | undefined,
  onUpdate: ((partial: AgentToolResult<unknown>) => void) | undefined,
  extensionCtx: ToolHost,
): Promise<Result<ToolOk<DetailsOf<D>>, ToolErr>> => {
  if (def.ensureAlive !== false) {
    // An open connection proves a daemon; the socket probe is only for telling a never-set-up session to run setup.
    if (client.transport().state() !== "open" && !(await daemonSocketMayExist())) {
      return notConnected("Browser harness not initialized. Run /browser-setup first");
    }
    const alive = def.ensureAlive === "connection" ? await client.ensureConnected() : await client.ensureAlive();
    if (!alive.success) return notConnected(alive.error.message);
  }
  // The named tab is resolved before the lane is entered, so a refused id costs no wait.
  const tabArg = def.page !== undefined ? tabArgOf(args) : undefined;
  let target: string | undefined;
  if (tabArg !== undefined) {
    const resolved = resolveControlledTargetId(client, tabArg);
    if (!resolved.success) return resolved;
    target = resolved.data;
  }
  let release: (() => void) | undefined;
  if (def.concurrency !== "parallel") {
    release = await client.mutationMutex().acquire();
    if (signal?.aborted) {
      release();
      return err({ kind: "invalid_state", message: "Tool execution aborted before entering serialized lane" });
    }
  }
  const run = async (): Promise<Result<ToolOk<DetailsOf<D>>, ToolErr>> => {
    // A tab handed to the user is theirs until browser_takeover; reading it stays allowed so the agent can see when
    // they are done. Inside a `tab` scope, current() is the named tab.
    if (def.page === "write") {
      const refusal = handoffRefusal(client, client.current()?.targetId);
      if (refusal !== undefined) return err(refusal);
    }
    if (def.foreground !== undefined) {
      const shown = await showTabIfHidden(client);
      if (!shown.success) {
        return err({
          kind: shown.error.kind === "timeout" ? "timeout" : "cdp_error",
          message: shown.error.message,
          details: { method: "Page.bringToFront" },
        });
      }
    }
    const finish = await callObserver?.({ name: def.name, concurrency: def.concurrency, args: withoutTab(args), client }).catch(() => undefined);
    // Only a serialized tool has the registry to itself; a parallel one would report tabs another call opened.
    const ownedBefore = def.page === "write" && def.concurrency !== "parallel" ? new Set(client.ownership().list()) : undefined;
    try {
      const handled = await def.handler(args, {
        client,
        signal,
        onUpdate: (u) => onUpdate?.(okResult(u)),
        extensionCtx,
      });
      if (handled.success && def.page !== undefined) await remarkTitle(client);
      const receipt = handled.success && ownedBefore !== undefined ? await actionReceipt(client, ownedBefore, handled.data.text) : "";
      const result = receipt === "" || !handled.success ? handled : ok({ ...handled.data, text: `${handled.data.text}${receipt}` });
      const note = await finish?.(result.success ? { ok: true } : { ok: false, error: result.error.message }).catch(() => undefined);
      return result.success && note !== undefined ? ok({ ...result.data, text: `${result.data.text}\n\n${note}` }) : result;
    } catch (e) {
      // A throw is a bug in the handler, not a tool outcome; it still has to reach the model as an error.
      const message = e instanceof Error ? e.message : String(e);
      await finish?.({ ok: false, error: message }).catch(() => undefined);
      return err({ kind: "internal", message });
    }
  };
  try {
    if (target === undefined) return await run();
    // The lane wait can outlast the tab's control: a browser_finish queued ahead may have closed or released it, and
    // attaching anyway would act on a page that is now the user's.
    if (release !== undefined) {
      const still = resolveControlledTargetId(client, target);
      if (!still.success) return still;
    }
    const scoped = await client.withTab(target, run);
    if (!scoped.success) {
      return err({
        kind: scoped.error.kind === "timeout" ? "timeout" : "cdp_error",
        message: `Could not attach to tab ${target}: ${scoped.error.message}`,
        details: { method: "Target.attachToTarget", targetId: target },
      });
    }
    return scoped.data;
  } finally {
    release?.();
  }
};

// pi has no error field on a resolved tool result: the agent loop marks a result isError only when
// execute rejects, and then stores the thrown message as the result text. So a failed handler throws.
const toPiTool = <S extends TSchema, D extends TSchema>(
  def: BrowserToolDefinition<S, D>,
  client: BrowserClient,
  placement: ToolPlacement,
): ToolDefinition<S> => {
  const defRenderCall = def.renderCall;
  const defRenderResult = def.renderResult;
  const isDetails = detailsGuard(def.details);
  return {
    ...placement,
    name: def.name,
    label: def.label,
    description: def.description,
    promptSnippet: def.promptSnippet,
    promptGuidelines: [...def.promptGuidelines],
    parameters: def.page !== undefined ? withTabParam(def.parameters) : def.parameters,
    ...(defRenderCall
      ? { renderCall: (args: Static<S>, theme: Theme) => defRenderCall(args, theme) }
      : {}),
    ...(defRenderResult
      ? {
          renderResult: (
            result: AgentToolResult<unknown>,
            options: ToolRenderResultOptions,
            theme: Theme,
            ctx: RenderResultContext<S>,
          ) => {
            // A replayed error carries only the thrown text (details are empty), so the tool's own renderer never sees it.
            if (ctx.isError) {
              const text = storedText(result, `${def.name} failed (internal): unknown error`);
              return new Text(theme.fg("error", text), 0, 0);
            }
            // Replayed details may predate the schema (older session, changed shape); then the stored text stands in.
            const details: unknown = result.details;
            if (!isDetails(details)) return new Text(storedText(result, ""), 0, 0);
            return defRenderResult({ ...result, details }, options.expanded, theme);
          },
        }
      : {}),
    async execute(_toolCallId, args, signal, onUpdate, extensionCtx) {
      const result = await runHandler(def, client, args, signal, onUpdate, extensionCtx);
      if (!result.success) throw new Error(renderToolError(def.name, result.error));
      return okResult(result.data);
    },
  };
};

// Every tool defined in this process, by name; script page handles and bin/pbh reach tools through it. A later
// definition under the same name (a test's variant of a built-in) replaces the earlier one.
const definedTools = new Map<string, BrowserTool>();
export const lookupBrowserTool = (name: string): BrowserTool | undefined => definedTools.get(name);

export const defineBrowserTool = <S extends TSchema, D extends TSchema = UntypedDetailsSchema>(
  def: BrowserToolDefinition<S, D>,
): DefinedBrowserTool<S, D> => {
  const parameters = def.page !== undefined ? withTabParam(def.parameters) : def.parameters;
  type ArgsCheck = { readonly check: (v: unknown) => v is Static<S>; readonly firstError: (v: unknown) => string };
  // Compiled on first use: most tools are only ever called by pi, which validates arguments itself.
  let argsCheck: ArgsCheck | undefined;
  const compileArgsCheck = (): ArgsCheck => {
    const validator = Compile(parameters);
    return {
      check: (v: unknown): v is Static<S> => validator.Check(v),
      firstError: (v: unknown): string => {
        const first = validator.Errors(v)[0];
        return first === undefined ? "" : ` (${first.instancePath === "" ? "/" : first.instancePath} ${first.message})`;
      },
    };
  };
  const tool: DefinedBrowserTool<S, D> = {
    ...def,
    register: (pi, client, placement = {}) => {
      pi.registerTool(toPiTool(def, client, placement));
    },
    invoke: async (client, args, ctx) => {
      argsCheck ??= compileArgsCheck();
      if (!argsCheck.check(args)) {
        return err({ kind: "invalid_args", message: `${def.name}: invalid arguments${argsCheck.firstError(args)}` });
      }
      return runHandler(def, client, args, ctx.signal, undefined, ctx.extensionCtx);
    },
  };
  definedTools.set(def.name, tool);
  return tool;
};

