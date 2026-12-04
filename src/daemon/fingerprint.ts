// A short hash of the code a daemon runs: the daemon entry plus every module it reaches through relative imports. The
// daemon takes it once at startup (the code it actually loaded); the extension takes it from the checkout when asked.
// When the two differ the daemon is running old code and should be restarted. Only daemon-side changes count, so a
// commit that touches tools alone does not ask for a restart (and another "Allow remote debugging" prompt).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// `from "./x"`, `from "../y.js"`, `import("./z")`, `import "./w"`: relative specifiers only; packages are not part of
// the checkout.
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;

const readModule = (base: string): { readonly path: string; readonly source: string } | undefined => {
  const stem = base.replace(/\.(?:js|mjs|ts)$/, "");
  for (const path of [`${stem}.ts`, join(stem, "index.ts"), base]) {
    try {
      return { path, source: readFileSync(path, "utf8") };
    } catch {
      // Try the next spelling.
    }
  }
  return undefined;
};

export const codeFingerprint = (entry: string): string | undefined => {
  const root = dirname(entry);
  const sources = new Map<string, string>();
  const queue = [entry];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const mod = readModule(next);
    if (mod === undefined || sources.has(mod.path)) continue;
    sources.set(mod.path, mod.source);
    for (const m of mod.source.matchAll(RELATIVE_IMPORT)) {
      const spec = m[1];
      if (spec !== undefined) queue.push(resolve(dirname(mod.path), spec));
    }
  }
  if (sources.size === 0) return undefined;
  // Paths relative to the entry, so the same code in two checkouts (a worktree) hashes the same.
  const hash = createHash("sha256");
  for (const path of [...sources.keys()].sort()) {
    hash.update(relative(root, path));
    hash.update("\0");
    hash.update(sources.get(path) ?? "");
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
};

// The daemon entry of this checkout, next to this file.
export const DAEMON_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "main.ts");
