// A pbh session: the tabs one working directory (or one --session name) owns across runs. Each run is a short process,
// so ownership lives in a small file under the pi agent dir; the browser keeps the tabs between runs, the way a pi
// session keeps them between turns, until a script calls browser.finish().
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { agentDir } from "../profile/paths";
import type { OwnershipSnapshot } from "../cdp/ownership";
import { isRecord } from "../util/guards";

export type SessionOwnership = OwnershipSnapshot;

// "pbh-<folder>-<hash of the full path>", or "pbh-<name>" for an explicit --session.
export const sessionNamespace = (cwd: string, name?: string): string => {
  const clean = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 32) || "x";
  if (name !== undefined && name !== "") return `pbh-${clean(name)}`;
  return `pbh-${clean(basename(cwd))}-${createHash("sha256").update(cwd).digest("hex").slice(0, 6)}`;
};

const storeFile = (namespace: string): string => join(agentDir(), "browser-harness-cli", `${namespace}.json`);

export const readSessionOwnership = (namespace: string): SessionOwnership => {
  try {
    const raw: unknown = JSON.parse(readFileSync(storeFile(namespace), "utf8"));
    if (!isRecord(raw)) return {};
    const ids = raw["ownedTargetIds"];
    const win = raw["harnessWindowTargetId"];
    const winId = raw["harnessWindowId"];
    const handed = raw["handedOff"];
    return {
      ...(Array.isArray(ids) ? { ownedTargetIds: ids.filter((v): v is string => typeof v === "string") } : {}),
      ...(isRecord(handed)
        ? { handedOff: Object.fromEntries(Object.entries(handed).filter((e): e is [string, string] => typeof e[1] === "string")) }
        : {}),
      ...(typeof win === "string" ? { harnessWindowTargetId: win } : {}),
      ...(typeof winId === "number" ? { harnessWindowId: winId } : {}),
    };
  } catch {
    return {};
  }
};

// Written whole and renamed into place, so a run killed mid-write leaves the previous record.
export const writeSessionOwnership = (namespace: string, state: SessionOwnership): void => {
  const file = storeFile(namespace);
  mkdirSync(join(agentDir(), "browser-harness-cli"), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, file);
};
