import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { requestTool } from "./request.js";
import { isObject, type BackendRunner, type JsonObject } from "./shared.js";
import { ToolArgs } from "./tool-args.js";

export function coverageFor(project: string, backend: BackendRunner) {
  return requestTool(
    "check_index_coverage",
    ToolArgs.parse("check_index_coverage", ["--project", project, "--scopes", "."]),
    backend,
  ).catch(() => undefined);
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 3000,
  }).trim();
}

export function snapshot(root: unknown) {
  if (typeof root !== "string" || !root) return;
  try {
    const commit = git(root, "rev-parse", "--verify", "HEAD");
    const dirty = Boolean(
      git(root, "status", "--porcelain", "--untracked-files=normal", "--", "."),
    );
    return { root: resolve(root), commit, dirty };
  } catch {
    return undefined;
  }
}

function cache(project: string, root: string, coverage: unknown) {
  const metadata = isObject(coverage) ? coverage.metadata : undefined;
  if (!isObject(metadata) || metadata.generation_matches === false) return;
  const generation = metadata.store_generation;
  // Timestamps alone can collide when two builds finish in the same second.
  if (typeof generation !== "string" || !generation || generation === "legacy") return;
  const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "cbm-axi", "indexes");
  const key = createHash("sha256")
    .update(JSON.stringify([project, resolve(root)]))
    .digest("hex");
  return { dir, file: join(dir, key + ".json"), generation };
}

export async function recordIndex(
  project: string,
  before: ReturnType<typeof snapshot>,
  backend: BackendRunner,
) {
  if (!before) return;
  const entry = cache(project, before.root, await coverageFor(project, backend));
  if (!entry) return;
  const after = snapshot(before.root);
  if (after?.commit !== before.commit) return;
  try {
    mkdirSync(entry.dir, { recursive: true, mode: 0o700 });
    const temp = entry.file + "." + randomUUID();
    writeFileSync(
      temp,
      JSON.stringify({
        generation: entry.generation,
        commit: before.commit,
        dirty: before.dirty || after.dirty,
      }),
      { mode: 0o600 },
    );
    renameSync(temp, entry.file);
  } catch {
    /* An unwritable cache must not turn a successful index into an error. */
  }
}

export function freshness(project: string, root: unknown, coverage: unknown): JsonObject {
  const unknown = { freshness: "unknown" };
  if (typeof root !== "string" || !root) return unknown;
  const entry = cache(project, root, coverage);
  if (!entry) return unknown;
  try {
    const saved = JSON.parse(readFileSync(entry.file, "utf8"));
    if (
      saved.generation !== entry.generation ||
      typeof saved.commit !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(saved.commit) ||
      typeof saved.dirty !== "boolean"
    )
      return unknown;
    const now = snapshot(root);
    if (!now) return unknown;
    const commits = {
      indexed_commit: saved.commit.slice(0, 7),
      current_commit: now.commit.slice(0, 7),
    };
    if (saved.commit === now.commit) {
      // A clean checkout cannot establish which uncommitted edits were indexed.
      return {
        ...commits,
        freshness: now.dirty ? "modified" : saved.dirty ? "unknown" : "current",
      };
    }
    const result: JsonObject = { ...commits, freshness: "stale" };
    try {
      git(root, "merge-base", "--is-ancestor", saved.commit, now.commit);
      result.commits_behind = Number(
        git(root, "rev-list", "--count", saved.commit + ".." + now.commit),
      );
    } catch {
      /* Diverged branches and shallow clones have no reliable distance. */
    }
    return result;
  } catch {
    return unknown;
  }
}
