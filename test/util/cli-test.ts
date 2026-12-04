import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { USAGE, parseArgs } from "../../src/cli/args";
import { sessionNamespace } from "../../src/cli/session";
import { guideText } from "../../src/cli/guide";

describe("pbh arguments", () => {
  it("reads a command, a file and options in any order", () => {
    assert.deepEqual(parseArgs(["run", "steps.mjs", "--session", "shop", "--timeout", "30"]), {
      command: "run", file: "steps.mjs", session: "shop", timeoutSeconds: 30,
    });
    assert.deepEqual(parseArgs(["--session", "x", "status"]), { command: "status", file: undefined, session: "x", timeoutSeconds: 120 });
  });

  it("answers --help with the usage and rejects what it does not know", () => {
    assert.equal(parseArgs(["--help"]), USAGE);
    const extra = parseArgs(["run", "a", "b"]);
    assert.ok(typeof extra === "string");
    assert.match(extra, /unexpected argument: b/);
    const zero = parseArgs(["run", "--timeout", "0"]);
    assert.ok(typeof zero === "string");
    assert.match(zero, /1 to 600 seconds/);
  });
});

describe("pbh sessions", () => {
  it("gives each working directory its own namespace, and --session a stable one", () => {
    const a = sessionNamespace("/work/shop");
    const b = sessionNamespace("/other/shop");
    assert.match(a, /^pbh-shop-[0-9a-f]{6}$/);
    assert.notEqual(a, b, "same folder name, different paths");
    assert.equal(sessionNamespace("/anywhere", "my task!"), "pbh-my-task-");
  });
});

describe("pbh guide", () => {
  it("starts and ends with the version, so a cut-off read is detectable", () => {
    const text = guideText("1.2.3").trimEnd().split("\n");
    assert.equal(text[0], "[pbh] usage guide v1.2.3");
    assert.equal(text.at(-1), "[pbh] end of guide v1.2.3");
  });
});

describe("pbh session file", () => {
  it("round-trips owned tabs and their handoffs, so a later run can take a handed-off tab back", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { readSessionOwnership, writeSessionOwnership } = await import("../../src/cli/session");
    const dir = mkdtempSync(join(tmpdir(), "pbh-session-"));
    const before = process.env["PI_CODING_AGENT_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = dir;
    try {
      writeSessionOwnership("pbh-test", { ownedTargetIds: ["t1", "t2"], handedOff: { t2: "sign in" }, harnessWindowId: 7 });
      assert.deepEqual(readSessionOwnership("pbh-test"), { ownedTargetIds: ["t1", "t2"], handedOff: { t2: "sign in" }, harnessWindowId: 7 });
      assert.deepEqual(readSessionOwnership("pbh-missing"), {});
    } finally {
      if (before === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
