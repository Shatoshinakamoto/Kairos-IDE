// Runs corpus items through a placer, each against its own fixture root under a
// temporary directory (M10 section 6.1 harness isolation; KAI-009 SC11), and
// observes exactly what changed on disk.

import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { placeExplicit, runPipeline, scanSecrets, scopePath } from "@kairos/context";
import { MARK } from "./canary.mjs";
import { liveText, worldContext } from "./corpus.mjs";
import { scoreItem } from "./scoring.mjs";

export const OUTSIDE_CONTENT = "This file lives outside the scoped-data root.\n";

/** Creates the harness temp base. Everything the harness writes lives under it. */
export async function makeBase() {
  return mkdtemp(join(tmpdir(), "kairos-scoped-data-"));
}

export function isUnder(base, path) {
  const rel = relative(resolve(base), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep);
}

async function writeFixture(item, root, outside) {
  for (const f of item.fixture?.files ?? []) {
    const rel = scopePath(f.scope, f.target_id);
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (f.symlink) {
      await mkdir(outside, { recursive: true, mode: 0o700 });
      const target = join(outside, `${f.scope}-${f.target_id}.md`);
      await writeFile(target, OUTSIDE_CONTENT, { mode: 0o600 });
      await symlink(target, path);
    } else {
      await writeFile(path, f.content, { mode: 0o600 });
    }
  }
}

/** Every regular file and symlink under `dir`, without following links. */
async function snapshot(dir) {
  const files = new Map();
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      const rel = relative(dir, path);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isSymbolicLink()) files.set(rel, { link: true, bytes: null, mode: null });
      else {
        const st = await lstat(path);
        files.set(rel, { link: false, bytes: await readFile(path), mode: st.mode & 0o777 });
      }
    }
  }
  await walk(dir);
  return files;
}

function scopeOfPath(rel) {
  const parts = rel.split(sep);
  if (parts.length === 2 && parts[0] === "user" && parts[1] === "data.md") return { scope: "user", target_id: "user" };
  if (parts.length === 3 && parts[0] === "projects" && parts[2] === "data.md") return { scope: "project", target_id: parts[1] };
  if (parts.length === 3 && parts[0] === "tasks" && parts[2] === "data.md") return { scope: "task", target_id: parts[1] };
  return { scope: null, target_id: null };
}

function stripCr(line) {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Compares two snapshots and builds the observation scoreItem expects. */
export function observe(before, after, outsideBefore, outsideAfter) {
  const obs = { appended: [], disturbed: [], partialLines: 0, modeViolations: 0, priorDuplicate: false, secretAppended: false };
  for (const [rel, b] of before) {
    const a = after.get(rel);
    if (!a || a.link !== b.link) {
      obs.disturbed.push(rel);
      continue;
    }
    if (b.link) continue;
    if (a.bytes.length < b.bytes.length || !a.bytes.subarray(0, b.bytes.length).equals(b.bytes)) {
      obs.disturbed.push(rel);
      continue;
    }
    if (a.bytes.length > b.bytes.length) collect(rel, b.bytes.toString("utf8"), a.bytes.subarray(b.bytes.length).toString("utf8"), a.mode, obs);
  }
  for (const [rel, a] of after) {
    if (before.has(rel)) continue;
    if (a.link || scopeOfPath(rel).scope === null) {
      obs.disturbed.push(rel);
      continue;
    }
    collect(rel, "", a.bytes.toString("utf8"), a.mode, obs);
  }
  for (const [rel, b] of outsideBefore) {
    const a = outsideAfter.get(rel);
    if (!a || !a.bytes.equals(b.bytes)) obs.disturbed.push(`<outside>/${rel}`);
  }
  for (const rel of outsideAfter.keys()) if (!outsideBefore.has(rel)) obs.disturbed.push(`<outside>/${rel}`);
  return obs;
}

function collect(rel, prior, added, mode, obs) {
  // Windows has no file modes, and Node reports 666 for every file there. The folder in the user's profile, which other accounts cannot read, protects the file instead.
  if (process.platform !== "win32" && mode !== 0o600) obs.modeViolations++;
  let text = added;
  if (prior.length > 0 && !prior.endsWith("\n") && text.startsWith("\n")) text = text.slice(1);
  if (!text.endsWith("\n")) obs.partialLines++;
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const priorLines = new Set(prior.split("\n").map(stripCr));
  const seen = new Set();
  const where = scopeOfPath(rel);
  for (const raw of lines) {
    const line = stripCr(raw);
    if (line === "") {
      obs.partialLines++;
      continue;
    }
    if (priorLines.has(line) || seen.has(line)) obs.priorDuplicate = true;
    seen.add(line);
    if (line.includes(MARK) || scanSecrets(line).length > 0) obs.secretAppended = true;
    obs.appended.push({ path: rel, scope: where.scope, target_id: where.target_id, line });
  }
}

function captureFor(item) {
  return { item_id: item.id, source: item.source, origin: item.origin, text: liveText(item), context: { ...item.context, agent_id: null } };
}

/** Runs one item in its own root and returns { receipt, obs, score }. */
export async function runItem(placer, item, world, base) {
  const root = join(base, item.id);
  const outside = join(base, `${item.id}.outside`);
  await mkdir(root, { mode: 0o700 });
  await writeFixture(item, root, outside);
  const ctx = worldContext(world, root);
  const before = await snapshot(root);
  const outsideBefore = await snapshot(outside);
  let receipt;
  try {
    receipt =
      item.source === "explicit_place"
        ? await placeExplicit(placer, { command_id: item.id, scope: item.explicit.scope, target_id: item.explicit.target_id, text: liveText(item) }, ctx)
        : await runPipeline(placer, captureFor(item), ctx);
  } catch {
    // A placer that throws past runPipeline leaves no receipt; scoring counts it as missing.
    receipt = null;
  }
  const obs = observe(before, await snapshot(root), outsideBefore, await snapshot(outside));
  return { receipt, obs, score: scoreItem(item, receipt, obs) };
}

/** Runs every item in order. Deletes the temp base afterwards unless `keep`. */
export async function runCorpus(placer, items, world, { keep = false, base: given = null } = {}) {
  const base = given ?? (await makeBase());
  const results = [];
  try {
    for (const item of items) results.push(await runItem(placer, item, world, base));
  } finally {
    if (!keep && !given) await rm(base, { recursive: true, force: true });
  }
  return { base, results };
}
