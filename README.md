# pi-browser-harness

![pi-browser-harness](https://raw.githubusercontent.com/lr00rl/pi-browser-harness/main/assets/hero.png)

**Let [pi](https://github.com/badlogic/pi-mono) agents work in the Chrome you are already using, without getting in your way.**

The agent works in your own browser: your profiles, logins and extensions, with no second browser and no data
migration. Its tabs open in the background of your window and never take focus. It knows which tabs are its own,
borrows one of yours only after you approve, ends each task by closing what it opened, and hands a tab to you when
a step is yours to do (a login, a CAPTCHA, a decision). Pages are read as an accessibility tree with stable element
refs, so the agent rarely needs screenshots. 46 tools run over one connection to Chrome; 16 only read and run in
parallel, the other 30 change the page or the browser and run one at a time. The same browser is available to
other agents (Claude Code, Codex, a shell script) through the `pbh` command.

This project started from [amankumarsingh77/pi-browser-harness](https://github.com/amankumarsingh77/pi-browser-harness)
0.16.0 and is now developed on its own. It aims at one person's daily Chrome shared with several agents, rather than
at a general-purpose automation browser. Fixes from the original are merged when they fit.

What sets it apart:

- **Your Chrome, in the background.** Agent tabs are unselected background tabs in your window (or in a background
  window of the pinned profile); no tool brings Chrome forward unless you turn background mode off.
- **A tab contract.** Owned tabs, borrowed tabs (only with your approval, never closed), `browser_finish` at the end
  of every task, and `browser_handoff` / `browser_takeover` for steps only you can do.
- **Several agents at once.** Every pi session shares one daemon and one Chrome connection, so Chrome asks to allow
  remote debugging once. Each session owns its tabs, and every page tool takes a `tab` argument, so subagents do
  not fight over the current tab.
- **Several steps per call.** `browser_run_script` gives a script `page` and `browser` handles over the same tools,
  so a known sequence runs in one call and returns a fresh snapshot.
- **Honest diagnostics.** `/browser-status` shows the daemon's pid, uptime, whether it runs the current code, the
  Chrome link state and whether macOS lets pi read Chrome's DevTools port file.

## Install

```bash
git clone https://github.com/lr00rl/pi-browser-harness.git
cd pi-browser-harness && npm ci
pi install "$(pwd)"
```

pi then loads the extension from that directory, so whatever branch is checked out there is what pi runs. The npm
package `pi-browser-harness` is the original project and has none of this one's changes.

Then enable remote debugging in your browser: open `chrome://inspect/#remote-debugging` (or `brave://inspect`,
`edge://inspect`), tick **Discover network targets**, and click **Allow**. Or relaunch the browser with
`--remote-debugging-port=9222`.

Finally, run `/browser-setup` in pi to connect. It is a one-time step: the connection survives across pi sessions
and reconnects on its own when Chrome restarts.

The first time you connect, you are asked which browser profile the agent should work in:

```
Select the browser profile the agent should use
    Work (work@example.com)
  ✓ Personal (personal@example.com)
    Testing (test@example.com)
    — Clear selection (use whichever window is focused) —
```

That choice is saved to `~/.pi/agent/browser-harness.json` and reused by every project until you change it with
`/browser-profile`. It decides which logins, cookies and extensions the agent works with. Skip the prompt and tabs
open in whichever profile currently has focus.

**Requires:** pi (latest), Node.js 22 or later, and Chrome, Chromium, Brave or Edge.

On macOS, the terminal that started pi (or the tmux server pi runs in) must be allowed to read the browser's
profile folder, where Chrome writes its DevTools port. If `/browser-setup` says `DevToolsActivePort exists but could
not be read`, give that terminal Full Disk Access in System Settings, then quit and reopen it.

---

## The mental model

Interaction is **ref-first**. `browser_snapshot` returns the accessibility tree, and every
interactive element carries a stable ref (`[eN]`) plus click coordinates `@(x,y)`:

```
[e7]  textbox  "Email"          @(412,288)
[e9]  combobox "Country"        @(412,344)
[e12] button   "Create account" @(456,412)
```

Pass the ref, not the coordinates, to `browser_click`, `browser_type`, `browser_select_option`,
`browser_focus`, `browser_upload_file`, or `browser_dispatch_key`. Refs are keyed to element
identity, so they re-resolve position at action time and survive the re-renders that SPA forms
trigger on every keystroke. Coordinates go stale the moment the layout reflows. `browser_click` by ref
scrolls the element into view first (inside scrolling lists too) and warns when something covers it;
an `x`/`y` outside the viewport is refused instead of clicking nothing.

Three things follow from that:

- **Never screenshot to find a click target.** The snapshot already has refs and coordinates.
- **Mutating calls append a "Page changes" diff.** Read it to confirm the step landed (a panel
  closed, a new `[eN]` appeared) instead of taking a screenshot to check.
- **`"ref is stale"` means the page changed.** Re-snapshot for fresh refs; don't retry blindly.

### Which tool answers your question

| You need to know… | Reach for |
|---|---|
| What's on the page, what's clickable | `browser_snapshot`, the default |
| One element's text, value, or geometry | `browser_execute_js`, one round trip |
| An article's readable content | `browser_read_page` |
| Why nothing happened after an action | `browser_console` |
| What the page requested over the network | `browser_network_requests` |
| Whether something *rendered* correctly | `browser_screenshot`, last resort, pixels only |

---

## Tools

### Reading the page

| Tool | Purpose |
|---|---|
| `browser_snapshot` | **Default.** Accessibility tree with `[eN]` refs and `@(x,y)` per interactive element. Same-site iframes are included under their iframe node, with working refs. `scope:"viewport"` shows only what is on screen and counts the rest. Optional `includeScreenshot`. |
| `browser_execute_js` | Surgical DOM reads: text, attributes, `getBoundingClientRect()`. Cheapest precise read. |
| `browser_page_info` | URL, title, viewport, scroll position, or the pending JS dialog, if one is blocking. |
| `browser_console` | JS errors and console output. Pass `sinceSeq` from the previous `nextCursor` to see only what an action caused. |
| `browser_screenshot` | PNG/JPEG capture. For verifying visual rendering only. |

### Web research

| Tool | Purpose |
|---|---|
| `browser_web_search` | Query → ranked `{title, url, snippet, rank}`, by scraping a real search results page in your Chrome. No API key. Links only. Walks the fallback ladder Google → Bing → DuckDuckGo → Brave until one answers, or searches only the `engine` you name. |
| `browser_read_page` | Reader mode. A `url` (opened and closed in its own tab), a controlled `targetId` / `tab`, or no args for the current controlled tab → clean article text, boilerplate stripped. |

Both run in isolated tabs and never disturb your current page.

### Interacting

| Tool | Purpose |
|---|---|
| `browser_click` | Click by `ref` (preferred) or viewport `x`/`y`. Compositor-level, so iframes and shadow DOM work. |
| `browser_select_option` | Choose in a native `<select>` by value, label, or index. Returns available options on no match. |
| `browser_focus` | Deterministic `.focus()`; no coordinate accuracy needed. |
| `browser_type` | Enter text into a field by `ref`/selector (replaces its value; `clear:false` appends) or into the focused element. Real input events, so autocomplete opens; returns the value read back. |
| `browser_press_key` | Press a key with an optional modifier bitfield. |
| `browser_dispatch_key` | Synthetic DOM `KeyboardEvent` on one element, for pages that ignore raw CDP keys. |
| `browser_scroll` | Scroll by delta. W3C wheel convention: positive `deltaY` = down. A hidden tab is scrolled from inside the page instead of being brought forward. |
| `browser_drag_and_drop` | Drag between two coordinate pairs. |

### Navigation and tabs

| Tool | Purpose |
|---|---|
| `browser_navigate` | Go to a URL in the current tab. |
| `browser_new_tab` / `browser_open_urls` | Open one tab, or many URLs in parallel. |
| `browser_go_back` / `browser_go_forward` / `browser_reload` | History. |
| `browser_list_tabs` / `browser_current_tab` | List tabs (`scope:"owned"` by default) and inspect the attached one. |
| `browser_switch_tab` / `browser_close_tab` | Switch owned tabs, or borrow an existing tab with `allowUnowned:true`; close owned tabs only. |
| `browser_finish` | End a task: close this session's tabs except the ones kept as a result (`deliverable`) or for you to continue (`handoff`), and release borrowed tabs. |
| `browser_handoff` / `browser_takeover` | Hand a tab to you for a login, CAPTCHA, 2FA or decision, then take it back once you are done. |

Every tool that acts on a page also takes an optional `tab`: an owned tab's id or 8+ hex prefix, or a borrowed
tab's exact id. The tool then acts on that tab without changing the session's current tab. Page-changing tools end
their result with a short receipt naming any tab the action opened and any JavaScript dialog it left open.

### Waiting and dialogs

| Tool | Purpose |
|---|---|
| `browser_wait_for` | Wait until a selector appears (or disappears with `gone:true`), or text shows up. **Prefer this over sleeping.** |
| `browser_wait_for_load` | Wait for `document.readyState === "complete"`. |
| `browser_wait` | Fixed delay, in seconds. |
| `browser_handle_dialog` | Accept or dismiss `alert` / `confirm` / `prompt`. |

### Network

| Tool | Purpose |
|---|---|
| `browser_network_requests` | Requests captured on the current tab since attach. Filter by URL, method, status, resource type, or recency; optional response bodies. |
| `browser_http_get` | Plain GET outside the browser. Much faster than navigate-then-read for JSON APIs, but no JS rendering. |
| `browser_set_headers` | Set extra HTTP request headers on the current owned tab. Values are not echoed in output. |
| `browser_clear_headers` | Clear extra HTTP request headers from the current owned tab. |

Extra headers persist for subsequent document, subresource, fetch, and XHR requests until cleared or
the tab closes. Create or select an owned tab before setting them, and clear them before switching
tabs or navigating the tab to another origin.

### Files and viewport

| Tool | Purpose |
|---|---|
| `browser_upload_file` | Set files on a file input, with a DataTransfer fallback for stubborn pages. |
| `browser_download` | Set the download directory and suppress the save-as prompt, or restore the default. Applies to the user's own downloads until restored. |
| `browser_print_to_pdf` | Print the page to PDF via `Page.printToPDF`. |
| `browser_viewport_resize` | Override viewport size and device pixel ratio for responsive checks. |

### Escape hatches

| Tool | Purpose |
|---|---|
| `browser_run_script` | Run a script that drives the browser through `page` and `browser` handles (the same tools), with Node access and raw CDP when needed. See [Scripts](#scripts-several-steps-in-one-call). |
| `browser_save_recipe` | Save the browser task the agent just finished as a replayable recipe. See [Saved recipes](#saved-recipes). |
| `browser_run_recipe` | Replay a saved recipe with no model calls, or list recipes when called with no name. |
| `browser_setup` | Agent-callable setup. Idempotent; this is how the agent recovers from `not initialized` on its own. |

`browser_snapshot`, `browser_network_requests`, `browser_console`, `browser_execute_js`,
`browser_web_search`, and `browser_read_page` ship custom TUI rendering: compact by default,
full output on **`Ctrl+O`** (`app.tools.expand`). The model always receives the complete result
regardless of render state.

---

## Recipes

### Fill a form on an SPA

Wait, snapshot once, then act by ref. No screenshots anywhere in this loop.

```
browser_wait_for({ selector: "#email" })
browser_snapshot()                                  // → [e7] textbox, [e9] combobox, [e12] button
browser_type({ ref: "e7", text: "a@b.com" })
browser_select_option({ ref: "e9", label: "India" })
browser_click({ ref: "e12" })                       // re-resolves position even after reflow
```

Each mutating call returns a "Page changes" diff; that is your confirmation the step landed.

### Extract data

```js
// One value
browser_execute_js({ expression: "document.querySelector('.price').innerText" })

// Structured
browser_execute_js({ expression: `JSON.stringify(
  Array.from(document.querySelectorAll('.result')).map(el => ({
    title: el.querySelector('h3')?.textContent,
    link:  el.querySelector('a')?.href,
  }))
)` })

// Skip the browser entirely for a JSON endpoint
browser_http_get({ url: "https://api.github.com/repos/lr00rl/pi-browser-harness" })
```

### Debug a failing page

```
browser_click({ ref: "e12" })
browser_console({ levels: ["error", "warn"] })      // did JS throw?
browser_network_requests({                          // did a request 4xx/5xx?
  urlPattern: "/api/",
  statusFilter: { min: 400 },
  includeResponseBodies: true
})
```

### Search, then read

```
browser_web_search({ query: "chrome devtools protocol overview", limit: 5 })
browser_read_page({ url: "<the best result's url>" })

// Search one engine only, with no fallback:
browser_web_search({ query: "chrome devtools protocol overview", engine: "bing" })
```

`details.engine` names the engine that answered, and `details.fallbacks` lists any engines that failed
first (CAPTCHA, no results, markup change, load failure).

Both tools open their own isolated tab, so neither disturbs the tab you are working in.

### Keyboard modifiers

Modifiers are a bitfield: `1` Alt · `2` Ctrl · `4` Meta/Cmd · `8` Shift.

```
browser_press_key({ key: "c", modifiers: 2 })    // Ctrl+C
browser_press_key({ key: "T", modifiers: 10 })   // Ctrl+Shift+T
```

---

## Saved recipes

Every page-changing browser call is journaled to `~/.pi/agent/browser-harness/journal/<session>.jsonl`
(user-only permissions, pruned after 30 days). Password values are never written.

After a multi-step task the agent offers to save it. `browser_save_recipe` turns that task into a YAML
file under `~/.pi/agent/browser-recipes/<site>/<name>.yaml` (or `.pi/browser-recipes/` in the project
with `project: true`), replacing the values you name as params with `{{param}}`. You confirm the recipe
before it is written. Saving over a name bumps `version` and keeps the old file under `.history/`.

Run one yourself with `/browser-recipe vendor-invoices-export month=2026-10` (no model involved), or ask
the agent ("run the invoices recipe for October"), which calls `browser_run_recipe`. `/browser-recipe`
with no name lists recipes; names tab-complete. Each step finds its element by role and name, waits up to
5s for it, and checks that the page changed the way the recorded run did. A status or alert message the
recorded run saw counts when its first words match, so "Exported 43 rows" satisfies "Exported 42 rows".

When a step fails, the replay stops and hands the agent the step, what it expected and a fresh snapshot.
The agent finishes your task from that step first, then calls `browser_save_recipe` with `repair_step`,
which replaces that step onward with what it just did, bumps `version` and keeps the old file. A failed
`/browser-recipe` goes to the agent the same way. If the page asks you to sign in, the replay stops and the
agent asks you to sign in; it never types credentials.

A recipe in the project's `.pi/browser-recipes/` comes from whoever wrote the repo, so it needs your
approval before its first run: you see its file, site, the URLs it opens, the files it uploads and its
downloads. The approval holds for those exact file bytes (kept in
`~/.pi/agent/browser-harness/trusted-recipes.json`); if the file changes, you are asked again. Without a UI
an unapproved project recipe does not run.

Reads are kept too: a `browser_http_get`, or a `browser_read_page` of a URL, becomes a read step, and a
replay returns what each one fetched (`browser_run_recipe` in its result, `/browser-recipe` as a message in
the session that starts no model turn). A read made with request headers or a tab id is left out, since
headers can carry credentials and a tab id means nothing next run. A `browser_execute_js` that changed
nothing is left out as well, so a replay does not return what it read; read data with `browser_http_get`
or `browser_read_page` when the recipe should hand it back.

If the site shows Cloudflare's "Just a moment..." check, a replay waits up to 30s for it to clear; if it
does not, the replay stops and the agent asks you to complete the check in the browser.

A task that typed into a password field, or used a `browser_execute_js` that changed the page or
`browser_run_script`, cannot be saved.

---

## Concurrency and isolation

**Parallel reads, serialized writes.** Observation tools run concurrently with each other and with
mutations. Mutations (`click`, `fill`, `type`, `scroll`, `navigate`, `switch_tab`, …) pass through a
shared async mutex and FIFO-queue automatically, so emitting several in one turn is safe.

```
browser_snapshot() + browser_network_requests({ sinceMs: 5000 }) + browser_http_get({ url: "..." })
```

**Staying out of your way.** The harness never takes macOS focus from the app you are working in. Its window is
created in the background, new tabs are opened from inside that window (so they never land in one of your windows),
no tool brings Chrome to the front, and a pinned profile's window is opened with `open -g`. Another agent driving the
same Chrome (Claude in Chrome, Codex, a second pi session) keeps its own tabs: on reconnect the harness only adopts
tabs that one of its own tabs opened, so a tab someone else put in its window is never closed by it.

**Where agent tabs go.** By default each agent tab opens as a background tab in your current Chrome window
(`Target.createTarget` with `background:true`: the tab is not selected and the window is not raised), as
long as the pinned profile is the one Chrome last used; otherwise the harness falls back to its own background
window. `PI_BROWSER_DEDICATED_WINDOW=1` always uses that window. Optionally (`PI_BROWSER_TAB_GROUPS=1`) the
tabs are also filed under one tab group per session (`pi · <project> · <id>`). The tab you are looking at never
changes and Chrome is never brought forward; agent tabs work without being selected. CDP has no
tab-group API, so the harness loads a small helper extension (`assets/agent-tabs-extension`, with the
`tabGroups`, `identity` and `identity.email` permissions) into the browser's current profile through
`Extensions.loadUnpacked`; it stays loaded until Chrome exits and is reloaded on the next connection.
When that is not possible (a remote browser, a browser that refuses it, or a pinned profile that is not
the last-used one) tabs go to a dedicated background window instead. `/browser-status` says which.
Tab groups are **off by default**: on a real Chrome 156 the first `Extensions.loadUnpacked` was followed by a
browser-process crash. Set `PI_BROWSER_TAB_GROUPS=1` to opt in.

**Tab ownership.** `browser_list_tabs`
defaults to `scope:"owned"` (pass `scope:"all"` to inspect other tabs); `browser_switch_tab` accepts
an existing tab only when you pass its full target ID with `allowUnowned:true` and approve the
interactive confirmation. Borrowed tabs remain outside the ownership registry, are never closed by
this extension, and are not decorated. The agent closes its tabs with `browser_finish` at the end of each task, and
whatever is still owned is closed at session shutdown, except a tab handed to you. The `page` and `browser` handles
of a script go through the same checks; the raw `daemon` handle does not, so the agent uses it only when you ask.

**Named tabs for subagents.** A pi session's current tab is shared by every agent in that session. Page tools take a
`tab` argument and then act on that tab inside their own scope, so two subagents can work on two tabs at the same
time without switching the current tab under each other.

---

## Ending a task, and handing steps to you

Every reply that used the browser ends with one `browser_finish`. It closes the tabs the session opened, except the
ones the agent keeps: a **deliverable** (the page is the result you asked for, such as a filled cart or a created
document) or a **handoff** (the task is unfinished and you continue from that page). Deliverables and borrowed tabs
are released: they stay open and the session stops controlling them. A handoff stays in the session, so a later
reply can take it back once you are done; the handoff is saved with the session and survives a pi reload. pi
sessions can run for days, so cleaning up per task rather than at shutdown keeps your window usable.

When a step is yours (a login the agent has no credentials for, a CAPTCHA, 2FA, a permission prompt, a decision),
the agent calls `browser_handoff` with what you need to do and stops. Until `browser_takeover`, tools that change
that page are refused, and `browser_close_tab` refuses it too, while reads still work so the agent can see when you
are done. The tab's title marker turns yellow, and with tab groups on, so does the session's group. A handed-off tab
is never closed by the session, not by `browser_finish` and not at shutdown.

```mermaid
stateDiagram-v2
  [*] --> owned: browser_new_tab, or a popup from an owned tab
  [*] --> borrowed: switch_tab allowUnowned, you approve
  owned --> handoff: browser_handoff
  borrowed --> handoff: browser_handoff
  handoff --> owned: browser_takeover
  handoff --> borrowed: browser_takeover
  owned --> closed: browser_finish, not kept
  owned --> released: browser_finish, kept
  borrowed --> released: browser_finish
  owned --> handoff: browser_finish, kept as handoff
  handoff --> handoff: browser_finish (stays in the session)
```

## Scripts: several steps in one call

When the next steps are already clear, one `browser_run_script` replaces a chain of tool calls. The script gets
`page` (the current tab) and `browser`, whose methods call the regular tools, so lanes, `tab` scoping, ownership,
borrow approval, the handoff gate and receipts all apply:

```js
// <tmpdir>/checkout.js
const tab = await browser.newTab("https://shop.example/cart");
await tab.waitFor({ text: "Your cart" });
await tab.click("e14");                       // a ref from an earlier snapshot of this page
await tab.fill("input[name=coupon]", "SPRING");
await tab.press("Enter");
await tab.waitFor({ text: "Coupon applied" });
return await tab.snapshot({ scope: "viewport" });
```

Page methods: `snapshot`, `click(ref | {x, y})`, `type`, `fill`, `select`, `check`, `press`, `goto`, `back`,
`forward`, `reload`, `waitFor`, `waitForLoad`, `scroll`, `screenshot` (returns the file path), `readPage`,
`evaluate(fn, arg)` (returns the value) and `call(toolName, args)` for anything else. `browser` has `tabs`, `newTab`,
`page(id)`, `finish(keep)` and `call`. A script may return any value; strings and JSON data become the result. The raw
client is still there as `daemon` for CDP the handles do not cover (see [Extending](#extending)).

## pbh: the same browser for other agents

`bin/pbh` runs a browser script from any shell through the same daemon, tools and rules. Link it onto your `PATH`
(`ln -s "$(pwd)/bin/pbh" ~/bin/pbh`) and run:

```bash
pbh run <<'JS'
const tab = await browser.newTab("https://example.com");
await tab.waitFor({ text: "Example Domain" });
return await tab.snapshot();
JS
```

Each working directory (or `--session <name>`) is its own session: its tabs persist between runs until a script
calls `browser.finish()` or you run `pbh finish`. `pbh status` shows the daemon and the session's tabs, and
`pbh guide` prints a usage guide that matches the installed code. Without a UI, pbh cannot ask you to approve
borrowing one of your tabs, so it only works in tabs it opens. Run one pbh command per session at a time: two runs
in the same session overwrite each other's record of its tabs, so give parallel work its own `--session`.

For agent hosts that load skills (Claude Code, Codex and others), `agent-skill/pbh/SKILL.md` is a thin entry skill
that tells the agent to run `pbh guide`. Nothing is installed into those hosts for you; they keep their own browser
extensions, and whether to add this skill is your choice.

---

## Extending

When the built-in tools can't express a workflow, write a script and run it. It executes inside the
harness process with a live CDP handle, far faster than chaining tool calls.

```js
write("<tmpdir>/scrape.js", `
  const results = [];
  for (const url of params.urls) {
    await daemon.session().call("Page.navigate", { url });
    await new Promise(r => setTimeout(r, 2000));
    results.push({ url, title: await daemon.evaluateJs("document.title") });
  }
  return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
`)

browser_run_script({ path: "<tmpdir>/scrape.js", params: { urls: [...] } })
```

**Bindings:** `params`, `daemon`, `require`, `signal`, `onUpdate`, `ctx`, `console`, `fetch`,
`JSON`, `Buffer`, `setTimeout`, `clearTimeout`.

`daemon` exposes `evaluateJs`, `pageInfo`, `listTabs`, `switchTab`, `newTab`, `closeTab`, `current`,
`status`, and `session()` for raw CDP (`call` · `callOnTarget` · `callBrowser` · `takeDialog`).

Scripts must live under the OS temp dir, the cwd, or `BH_SCRIPT_DIR`, and every call carries a
mandatory timeout (60s default, 600s max). They land on disk first, so they're reviewable and
re-runnable.

When a run times out or is cancelled, its `daemon` is cut off: every later browser call throws, so a
navigate loop stops at its next call instead of running on in the background. Release handles it was
given (such as a `mutationMutex()` release) keep working, so cleanup in a `finally` still runs. Scripts
share the session's current tab, so only one runs at a time; a second `browser_run_script` is refused
until the first ends.

### Contributing tools from another pi extension

Another extension can add its own `browser_*` tools to this harness. Contributed tools share the
same client, mutation mutex, tab ownership, and lane prompt as the built-ins, so a `serialized` tool
you add queues behind `browser_click` exactly as `browser_type` does.

Define the tool with `defineBrowserTool` and hand it to `registerBrowserTools` at your extension's
load time, before pi emits `session_start`. The harness registers it with pi on the next
`session_start` alongside the built-ins.

```ts
// my-extension/src/index.ts
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import { defineBrowserTool, registerBrowserTools, ok } from "pi-browser-harness/src/index.ts";
import { evalJs } from "pi-browser-harness/src/domains/cdp-call.ts";

const pageHeightTool = defineBrowserTool({
  name: "browser_page_height",
  label: "Browser Page Height",
  description: "Report the document's full scroll height in CSS pixels.",
  promptSnippet: "Measure the page's scroll height",
  promptGuidelines: [],
  parameters: Type.Object({}),
  concurrency: "parallel",
  handler: async (_args, { client }) => {
    const height = await evalJs(client, "document.documentElement.scrollHeight");
    if (!height.success) return height;
    return ok({ text: `Scroll height: ${String(height.data)}px` });
  },
});

export default function myExtension(_pi: ExtensionAPI): void {
  const added = registerBrowserTools([pageHeightTool]);
  if (!added.success) console.warn(added.error.message);
}
```

`registerBrowserTools` returns a `Result`. The whole batch is rejected, and nothing is added, when any
name is already taken by a built-in, an earlier contribution, or another tool in the same batch. Pick
`concurrency: "serialized"` for anything that changes page or tab state; `"parallel"` for reads.
`browserTools()` lists what the harness will register, built-ins plus contributions so far.

A tool that wants a custom result view declares a `details` schema next to `parameters`. The handler
then returns `details` of that shape, and `renderResult` receives them typed. pi stores details with
the session and replays them later; the harness validates replayed details against the schema first,
so a renderer never sees a stale shape from an older session (it falls back to the stored text instead).
Details must be plain JSON: no `Map`s, and omit a key rather than setting it to `undefined`.

```ts
import { Text } from "@mariozechner/pi-tui";

const PageHeightDetails = Type.Object({ height: Type.Number(), unit: Type.Literal("px") });

const pageHeightTool = defineBrowserTool({
  // ...name, label, description, promptSnippet, promptGuidelines, parameters, concurrency as above
  details: PageHeightDetails,
  handler: async (_args, { client }) => {
    const height = await evalJs(client, "document.documentElement.scrollHeight");
    if (!height.success) return height;
    const px = typeof height.data === "number" ? height.data : 0;
    return ok({ text: `Scroll height: ${px}px`, details: { height: px, unit: "px" } });
  },
  renderResult: (result, _expanded, theme) =>
    new Text(theme.fg("muted", `${result.details.height}${result.details.unit}`), 0, 0),
});
```

Tools without a `details` schema need nothing extra: they may still attach any JSON object for logs,
and their `renderResult` (if any) sees it untyped.

### Known limits

- **Cross-site iframes.** They run in their own process as separate targets, so snapshots do not include them.
  Use `browser_execute_js` with the iframe's `targetId`, or click by coordinates.
- **Tab groups are opt-in.** The only real-Chrome run of `Extensions.loadUnpacked` crashed the browser; until
  that is understood, `PI_BROWSER_TAB_GROUPS=1` is required.
- **One "Allow" per daemon start.** Chrome asks to allow every new remote-debugging connection. The daemon keeps
  one connection for all pi sessions and stays up for 12 idle hours, so this comes back only after a restart.
- **macOS privacy.** Chrome's DevTools port file sits in its profile folder, which macOS 27 lets only approved apps
  read. Grant Full Disk Access to the terminal that started pi (for tmux: the terminal that started the tmux server).

Two extension points are documented but not implemented; the escape hatches that exist today are
listed with each.

- **No per-tab extension slot.** `TabSession` in `src/cdp/session.ts` carries only the harness's own
  per-tab state (session id, dialog, page-info cache). A contributed tool cannot stash its own state
  on a tab. Keep per-tab state in your extension keyed by `targetId` from `browser_current_tab` or
  `browser_list_tabs`, or compute it on demand with `browser_run_script` through `daemon.session(targetId)`.
- **Hardcoded browser list.** `src/profile/paths.ts` knows the user-data directories of a fixed set
  of Chromium browsers, so `/browser-profile` cannot discover one that is not on that list. Point the
  harness at any Chromium profile directory with `CHROME_USER_DATA_DIR`, or skip discovery entirely
  by attaching to a running browser's DevTools endpoint with `BU_CDP_WS`.

---

## Commands, flags, and environment

| Command | Purpose |
|---|---|
| `/browser-setup` | Connect pi to your browser. Run once; idempotent. |
| `/browser-profile` | Pick which browser profile the agent works in. Remembered across sessions. |
| `/browser-background` | On by default: the browser is never brought forward. `off` lets a tool that needs the page on screen bring a hidden tab forward. Remembered across sessions. See [Working in the background](#working-in-the-background). |
| `/browser-borrow` | `auto` by default: lets local sessions, headless subagents, and `pbh` borrow existing non-privileged tabs (`allowUnowned:true`) without prompting (privileged pages stay blocked and borrowed tabs are never closed). `ask` prompts in Pi before borrowing. Remembered across sessions. |
| `/browser-status` | Connection state, selected profile, background and borrow modes, the daemon's pid, uptime and whether it runs this checkout's code, the Chrome link, whether `DevToolsActivePort` is readable, and the current page. |
| `/browser-restart-daemon` | Stop the shared daemon and start this checkout's. Use it when `/browser-status` says the daemon's code changed. Every pi session loses its connection for a moment and Chrome asks to allow remote debugging again, so it asks first. |
| `/browser-reload-daemon` | Reconnect this session to the daemon. It does not restart the daemon. Rarely needed: the transport reconnects on its own. |
| `/browser-recipe` | Replay a saved recipe: `/browser-recipe NAME key=value`. No name lists recipes. |

| Flag / variable | Effect |
|---|---|
| `--browser-namespace <name>` | Override the session namespace (default: auto-generated). |
| `--browser-direct` | Declare all browser tools to the model. By default they stay out of the request and are called from `codemode` scripts, which saves about 35,000 characters per request. Use it for sessions that are mostly clicking and looking. |
| `--browser-debug-clicks` | Save annotated click screenshots for debugging. Equivalent to `BH_DEBUG_CLICKS=1`. |
| `BU_CDP_WS` | Attach to a browser by WebSocket URL instead of discovering one. The daemon reads this when it starts, so stop a running daemon first. |
| `BH_DEBUG_CLICKS` | Same as `--browser-debug-clicks`. |
| `BU_CDP_PORTS` | Extra ports to probe during CDP discovery, beyond 9222. |
| `BH_SCRIPT_DIR` | Additional directory `browser_run_script` will accept paths from. |
| `PI_BROWSER_DEDICATED_WINDOW` | `1` keeps agent tabs in a dedicated background window instead of your window. |
| `PI_BROWSER_TAB_GROUPS` | `1` opts in to agent tab groups in your window (off by default; see "Where agent tabs go"). |
| `PI_BROWSER_AUTO_APPROVE_BORROW` | `0` or `ask` overrides `/browser-borrow` to require the per-tab borrow confirmation prompt; `1` or `auto` skips prompting. |
| `PI_BROWSER_DAEMON_IDLE_MS` | Idle timeout (ms, or `off`) once Chrome is disconnected and no clients remain. While Chrome is connected, the daemon stays alive indefinitely so Chrome does not re-prompt for remote debugging. |
| `PI_BROWSER_NODE` | Node executable used to run the daemon. Defaults to the one running pi, or `node` from `PATH` when pi is a Bun-compiled binary. |

---

## Anti-patterns

- **Don't launch your own browser.** You're attached to the user's real Chrome.
- **Don't type credentials.** At an auth wall, call `browser_handoff` and stop.
- **Don't leave tabs behind.** End each task with `browser_finish`.
- **Don't screenshot to understand a page, find coordinates, or read a value.** `browser_snapshot`
  and `browser_execute_js` are cheaper and exact.
- **Don't guess CSS selectors** when a snapshot ref exists.
- **Don't sleep to wait.** `browser_wait_for` is deterministic; `browser_wait` is a last resort.
- **Don't ignore dialogs.** They freeze the page's JS thread; `browser_page_info` reports them,
  `browser_handle_dialog` clears them.

---

## Architecture

```
pi agent
   │  browser_* tools (in-process extension)
   ▼
pi-browser-harness  ──►  daemon (Unix socket / named pipe)  ──►  Chrome
                              CDP WebSocket
```

A long-lived daemon owns the CDP connection, so it outlives individual pi sessions, which is why
you only see Chrome's "Allow Remote Debugging" prompt once. `browser_run_script` executes in the
harness process with direct daemon and Node access.

### Prompt guidance

Tool descriptions and parameter schemas own per-tool usage. Tool guidelines add only decisions
and caveats not already covered there. The browser prompt carries cross-tool rules:
tab isolation, concurrency, checking mutations, and stale-ref recovery. These rules are available
before and after connection. Longer recipes remain in this README and the bundled skill
rather than being copied into the browser prompt.

---

### When the browser is closed

If no browser is running, `/browser-setup` can open one for you:

- **Interactive session.** Setup asks "Open Chrome?" first. Your windows and tabs come back as you left them.
- **No UI (print mode, CI).** Setup opens the browser without asking only when a profile is pinned
  (`/browser-profile`), because the pin already says which browser and profile to use.

Setup never opens a browser when `BU_CDP_WS` is set, when a Linux session has no display, or when
several browsers are installed and no profile is pinned (it will not guess). Opening the browser does
not turn remote debugging on: if you have never enabled it, setup opens the browser and then shows
the usual `chrome://inspect/#remote-debugging` instructions.

### Browser on another machine

The browser does not have to run on the machine pi runs on. `/browser-setup` connects to any DevTools
endpoint it can reach, which covers pi in WSL2 driving a browser on the Windows host, a browser behind
an SSH tunnel, and a browser in a container.

- **Port on loopback.** Make the browser's DevTools port answer on `127.0.0.1:9222` where pi runs.
  Setup finds it with no configuration; add other ports with `BU_CDP_PORTS`.
  - SSH: forward the port with `-L 9222:127.0.0.1:9222`.
  - WSL2: the Windows host's localhost is reachable from WSL only with mirrored networking
    (`networkingMode=mirrored` in `.wslconfig`). With the default NAT networking, forward the port
    yourself or use `BU_CDP_WS`. Check with `curl http://127.0.0.1:9222/json/version` from WSL.
- **Explicit endpoint.** Set `BU_CDP_WS` to the browser's WebSocket URL (the `webSocketDebuggerUrl`
  from `http://<host>:<port>/json/version`).

`BU_CDP_WS` and `BU_CDP_PORTS` are the only endpoint variables read. Profile selection
(`/browser-profile`) is unavailable for a browser on another machine, because its profiles are on
that machine's disk; the agent works in whichever window is focused.

### Working in the background

Background mode is **on by default**: the harness never brings Chrome, one of its windows
or one of its tabs to the front. Agent tabs are opened in the background (see
"Staying out of your way" under [Concurrency and isolation](#concurrency-and-isolation)), and every tool is sent to the tab
as it is, hidden or not. `/browser-status` shows the setting.

`/browser-background off` is an escape hatch for a page that misbehaves while its tab is hidden. With it
off, a tool that needs the page on screen brings a hidden agent tab forward first, which takes focus. Tabs
are still created in the background either way. `/browser-background on` restores the default; the choice
is saved with your profile selection and applies to every later session.

| What the agent does | Background mode on (default) | Background mode off |
|---|---|---|
| Opens a tab or the harness window | Background, never selected in your window | Same |
| `browser_switch_tab` | Attaches without selecting a tab in your window | Same |
| Reads, navigates, types, presses keys | Works on the hidden tab | Same |
| `browser_click`, `browser_drag_and_drop`, a screenshot | Sent to the hidden tab as it is | A hidden tab is brought forward first |
| `browser_scroll` | Wheel on a visible tab; a hidden tab is scrolled from inside the page | A hidden tab is brought forward, then wheeled |

Measured on Chrome 157 on macOS: clicks, typing and screenshots on a hidden or background tab neither
raised Chrome nor failed, and only wheel input did not reach a hidden tab. The original project reports that on
Chrome 153 on Linux a press raises Chrome and a never-shown tab's capture does not return; if you see
either, turn background mode off for that task.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `DevToolsActivePort not found` | Open `chrome://inspect/#remote-debugging`, tick **Discover network targets**, click **Allow**. Or relaunch with `--remote-debugging-port=9222`. |
| `No browser found` | No browser process on this machine and nothing answering on the DevTools port. Open Chrome/Brave/Edge, then `/browser-setup`. For a browser on another machine, see [Browser on another machine](#browser-on-another-machine). Setup offers to open a closed browser itself; see [When the browser is closed](#when-the-browser-is-closed) for when it does not. |
| `Opened <browser>, but it did not start` | Setup launched the browser but nothing came up within 15s (often no display). Open it yourself, then `/browser-setup`. |
| `Browser harness not initialized` | Run `/browser-setup`, or let the agent call `browser_setup` itself. |
| `DevToolsActivePort exists but could not be read` | macOS denied the read. Give the terminal that started pi (or its tmux server) Full Disk Access, quit and reopen it, then `/browser-setup`. `/browser-status` shows the current state. |
| `/browser-status` says the daemon's code changed | It still runs the code it started with. Run `/browser-restart-daemon`. |
| `Tab … is handed to the user` | The agent handed that tab to you. Finish the step, tell the agent, and it calls `browser_takeover`. |
| `ref is stale` | The page re-rendered. Re-run `browser_snapshot` for fresh refs. |
| Page looks loaded but content is missing | SPA still rendering. Use `browser_wait_for({ selector })`, not a fixed sleep. |
| Click did nothing | Check `browser_console` for a thrown error, then `browser_network_requests` for a failed call. |
| Actions all hang | A JS dialog is blocking. `browser_page_info` reports it; `browser_handle_dialog` clears it. |
| No `[eN]` ref for your target | The element wasn't exposed as interactive. Fall back to a CSS `selector`, or `browser_execute_js` with `getBoundingClientRect()`. |
| Connected but the wrong browser responds | A stale `DevToolsActivePort` file. Quit every Chromium-family browser, reopen one, then `/browser-setup`. |
| Agent acts as the wrong account | No profile is pinned, so tabs open in whichever profile has focus. Run `/browser-profile` and pick one. |
| `couldn't open a window in "…" automatically` | The profile window couldn't be opened for you. Open that profile from the browser's profile menu, then retry. The harness never falls back to a different profile silently. |

---

## Security

This extension drives your real browser. The agent can read any page you're signed into, submit
forms, and act inside authenticated sessions. `browser_run_script` is full code execution in the pi
process with unrestricted `require`: **review any script before running it.** Scripts are
path-restricted and timeout-bounded, but that is a blast-radius limit, not a sandbox.

---

## Contributing

`npm run check` runs the typecheck, the boundary scan, the type-aware ESLint pass and the test suite in that order.
`npm run e2e` drives the real tools against a throwaway Chrome with its own profile, port and daemon socket, so your
Chrome and daemon are never touched: headless by default, or `-- --windowed` for a real window opened in the
background. An unchanged rerun skips; `-- --force` runs anyway. [CONTRIBUTING.md](CONTRIBUTING.md) has the code
conventions, and [CHANGELOG.md](CHANGELOG.md) the history up to the point this project went its own way.

To pick up fixes from the original project, merge rather than rebase (the history here is published), and resolve
conflicts in a separate worktree so the checkout pi loads stays intact:

```bash
git fetch upstream
git worktree add ../pbh-merge main && cd ../pbh-merge
git merge upstream/main
```

## License

MIT, see [LICENSE](LICENSE). The original project's copyright notice is kept there.
