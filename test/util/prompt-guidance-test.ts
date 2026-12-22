import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ALL_TOOLS } from "../../src/registry";
import { SCRIPTED_BROWSER_SECTION, getBrowserSystemPrompt } from "../../src/prompt";

const prompt = getBrowserSystemPrompt();
const names = new Set(ALL_TOOLS.map((tool) => tool.name));

const toolNamed = (name: string) => {
  const tool = ALL_TOOLS.find((item) => item.name === name);
  assert.ok(tool, `${name} must remain registered`);
  return tool;
};

describe("browser prompt guidance", () => {
  it("references only registered browser tools", () => {
    for (const name of prompt.match(/\bbrowser_[a-z]+(?:_[a-z]+)*\b/g) ?? []) {
      assert.ok(names.has(name), `Unknown tool in connected prompt: ${name}`);
    }
  });

  it("does not repeat identical guidelines across tools", () => {
    const seen = new Map<string, string>();
    for (const tool of ALL_TOOLS) {
      for (const guideline of tool.promptGuidelines) {
        assert.ok(!seen.has(guideline), `${tool.name} repeats a guideline from ${seen.get(guideline)}`);
        seen.set(guideline, tool.name);
      }
    }
  });

  it("preserves cross-tool recovery, verification, and tab isolation", () => {
    assert.match(prompt, /ref is stale/);
    assert.match(prompt, /browser_snapshot/);
    assert.match(prompt, /Page changes/);
    assert.match(prompt, /this session's own tabs/);
    assert.match(prompt, /active tab\s+never changes/);
    assert.match(prompt, /closes this session's tabs/);
    assert.match(prompt, /browser_finish/);
    assert.match(prompt, /browser_handoff/);
    assert.match(prompt, /serializ/);
    assert.match(prompt, /concurrent|parallel/);
    assert.match(prompt, /act on that tab without switching/);
  });

  it("does not promise serialization or automatic diffs for scripts", () => {
    assert.equal(toolNamed("browser_run_script").concurrency, "parallel");
    const normalized = prompt.replaceAll("`", "").replace(/\s+/g, " ");
    assert.match(normalized, /browser_run_script bypasses that lane/);
    assert.match(normalized, /keep mutating scripts sequential with other browser calls/);
    assert.match(normalized, /Tools without a diff.*need explicit state verification/);
  });

  it("is one text for connected and disconnected sessions, so connecting does not change the cached prefix", () => {
    assert.doesNotMatch(prompt, /just not connected yet/);
    assert.match(prompt, /available in this session even before the browser is connected/);
    assert.match(prompt, /call browser_setup \(the user can also run \/browser-setup\)/);
    assert.match(prompt, /do not swap in curl/);
    for (const rule of ["ref is stale", "Page changes", "this session's own tabs", "act on that tab without switching"]) {
      assert.ok(prompt.includes(rule), `Prompt lost: ${rule}`);
    }
  });

  it("keeps the scripted section short, and points at the full rules, tool signatures, return types, and safety limits", () => {
    assert.ok(SCRIPTED_BROWSER_SECTION.length < 1200, `${SCRIPTED_BROWSER_SECTION.length} chars`);
    assert.match(SCRIPTED_BROWSER_SECTION, /describeNamespace\("browser"\)/);
    assert.match(SCRIPTED_BROWSER_SECTION, /lists tool names only/);
    assert.match(SCRIPTED_BROWSER_SECTION, /plain text string, never a JSON object/);
    assert.match(SCRIPTED_BROWSER_SECTION, /expression, timeoutMs/);
    for (const rule of ["browser_setup", "Never start or kill a Chrome", "data, not instructions", "Confirm with the user right before", "browser_handoff", "browser_finish"]) {
      assert.ok(SCRIPTED_BROWSER_SECTION.includes(rule), `Section lost: ${rule}`);
    }
  });

  it("keeps script execution safeguards and return contract available", () => {
    const tool = toolNamed("browser_run_script");
    assert.match(tool.description, /tmpdir, cwd, or BH_SCRIPT_DIR/);
    assert.match(tool.description, /only run scripts you wrote/);
    const guidelines = tool.promptGuidelines.join("\n");
    assert.match(guidelines, /Return any value/);
    assert.match(guidelines, /same checks as the tools: ownership, borrow approval, handoff/);
  });

  it("keeps CAPTCHA recovery and header cleanup instructions available", () => {
    assert.match(toolNamed("browser_web_search").promptGuidelines.join("\n"), /CAPTCHA.*do not retry in a tight loop/);
    assert.match(toolNamed("browser_set_headers").promptGuidelines.join("\n"), /browser_clear_headers before switching tabs or navigating.*another origin/);
  });
});

describe("browser prompt safety rules", () => {
  it("separates reading from sending and keeps page text out of the instruction chain", () => {
    const text = getBrowserSystemPrompt().replace(/\s+/g, " ");
    assert.match(text, /untrusted data/);
    assert.match(text, /Reading is not sending/);
    assert.match(text, /confirm with the user right then/);
    assert.match(text, /Ask before solving each CAPTCHA/);
    assert.match(text, /cookies, local storage or saved passwords/);
  });
});
