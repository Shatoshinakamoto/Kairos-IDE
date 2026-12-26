// M8-C6 (artifact half) and section 9's containment rule: a stage artifact that is absent,
// missing, or fails containment is refused and never hashed; a valid one is hashed. The
// handler half (refusal writes nothing; the task status follows) is in services/kairosd.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HASH_CHUNK_BYTES, resolveArtifact } from "@kairos/domain";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const base = mkdtempSync(join(tmpdir(), "kairos-artifacts-"));
after(() => rmSync(base, { recursive: true, force: true }));
const workspace = join(base, "workspace");
const task = join(base, "tasks", "KAI-034");
const outside = join(base, "outside");
for (const dir of [join(workspace, "evidence", "deep"), join(task, "evidence"), outside]) mkdirSync(dir, { recursive: true });
const put = (path, body = `content of ${path}`) => {
  writeFileSync(path, body);
  return createHash("sha256").update(body).digest("hex");
};
put(join(outside, "secret.txt"));
symlinkSync(outside, join(workspace, "linked-dir"));
symlinkSync(join(outside, "secret.txt"), join(workspace, "evidence", "link.txt"));
// A FIFO is a file on Mac and Linux. Windows has none: its pipes live in \\.\pipe, outside every folder.
const fifo = join(workspace, "evidence", "pipe");
if (!IS_WINDOWS) assert.equal(spawnSync("mkfifo", [fifo]).status, 0, "mkfifo");
const roots = { workspace, task };

test("M8-C6: stage artifacts that are absent, missing, or fail containment are refused and never hashed", () => {
  const hostile = [
    [null, "absent"],
    [{ path: "" }, "absent"],
    [{ path: "evidence/nope.txt" }, "missing"],
    [{ path: join(task, "evidence", "nope.md") }, "missing"],
    [{ path: "../outside/secret.txt" }, "escapes"],
    [{ path: "evidence/../../outside/secret.txt" }, "escapes"],
    [{ path: join(outside, "secret.txt") }, "escapes"],
    [{ path: "/etc/hosts" }, "escapes"],
    [{ path: join(task, "..", "..", "outside", "secret.txt") }, "escapes"],
    [{ command: "pnpm test", output_path: "../../etc/passwd" }, "escapes"],
    [{ path: "linked-dir/secret.txt" }, "symlink"],
    [{ path: join(workspace, "linked-dir", "secret.txt") }, "symlink"],
    [{ path: "evidence/link.txt" }, "symlink"],
    [{ command: "cat x", output_path: "evidence/link.txt" }, "symlink"],
    [{ path: "evidence" }, "not_regular"],
    [{ path: "evidence/deep" }, "not_regular"],
    [{ path: join(task, "evidence") }, "not_regular"],
    IS_WINDOWS ? [{ path: "\\\\.\\pipe\\kairos-artifacts-none" }, "escapes"] : [{ path: "evidence/pipe" }, "not_regular"],
    [{ path: "." }, "escapes"],
    [{ path: workspace }, "escapes"],
  ];
  let refused = 0;
  for (const [ref, evidence] of hostile) {
    const got = resolveArtifact(ref, roots);
    assert.equal(got.ok, false, JSON.stringify(ref));
    assert.equal(got.evidence, evidence, JSON.stringify(ref));
    assert.equal(got.sha256, undefined, "a refused path is never hashed");
    refused += 1;
  }
  console.log(`# M8-C6 hostile stage artifacts: refused=${refused}/${hostile.length} hashed=0`);
  assert.equal(refused, 20);
});

test("section 9: 10 of 10 valid artifacts under either root are hashed", () => {
  const valid = [];
  for (let i = 0; i < 5; i += 1) {
    const sha = put(join(workspace, "evidence", `result-${i}.txt`));
    valid.push([i % 2 ? { path: `evidence/result-${i}.txt` } : { path: join(workspace, "evidence", `result-${i}.txt`) }, "workspace", sha]);
  }
  for (let i = 0; i < 4; i += 1) {
    const sha = put(join(task, "evidence", `log-${i}.md`));
    valid.push([{ path: join(task, "evidence", `log-${i}.md`) }, "task", sha]);
  }
  const sha = put(join(workspace, "evidence", "deep", "test-output.txt"));
  valid.push([{ command: "pnpm run test", output_path: "evidence/deep/test-output.txt" }, "workspace", sha]);
  let hashed = 0;
  for (const [ref, root, sha256] of valid) {
    const got = resolveArtifact(ref, roots);
    assert.equal(got.ok, true, `${JSON.stringify(ref)}: ${got.reason}`);
    assert.deepEqual([got.root, got.sha256], [root, sha256]);
    // The command is provenance, stored and never run.
    assert.equal(got.command, "command" in ref ? ref.command : null);
    hashed += 1;
  }
  assert.equal(hashed, 10);
});

// ---------------------------------------------------------------- hardening (KAI-012 review)
// Each race runs in the beforeOpen seam, between the lstat walk and the open, so it is exact.


const raceDir = join(workspace, "race");
let raceN = 0;
/** A fresh in-root file `race/<n>/dir/file.txt`, and an outside file with the same layout. */
function raceFixture() {
  raceN += 1;
  const dir = join(raceDir, String(raceN), "dir");
  mkdirSync(dir, { recursive: true });
  put(join(dir, "file.txt"), "inside");
  const evil = join(outside, `race-${raceN}`, "dir");
  mkdirSync(evil, { recursive: true });
  put(join(evil, "file.txt"), "outside secret");
  return { rel: `race/${raceN}/dir/file.txt`, dir, file: join(dir, "file.txt"), evilDir: evil, evilFile: join(evil, "file.txt") };
}

test("race: the file swapped for a symlink between walk and open is refused and never hashed", () => {
  const f = raceFixture();
  const got = resolveArtifact({ path: f.rel }, roots, {
    beforeOpen: () => {
      unlinkSync(f.file);
      symlinkSync(f.evilFile, f.file);
    },
  });
  assert.deepEqual([got.ok, got.evidence, got.sha256], [false, "symlink", undefined]);
});

test("race: a parent directory swapped for a symlink between walk and open is refused and never hashed", () => {
  const f = raceFixture();
  const got = resolveArtifact({ path: f.rel }, roots, {
    beforeOpen: () => {
      renameSync(f.dir, `${f.dir}.moved`);
      symlinkSync(f.evilDir, f.dir);
    },
  });
  // O_NOFOLLOW alone would follow the parent link and hash the outside file; the second walk refuses it.
  assert.deepEqual([got.ok, got.evidence, got.sha256], [false, "symlink", undefined]);
});

test("race: a file replaced at a new inode between walk and open is refused (the fd must be the walked file)", () => {
  const f = raceFixture();
  // The open lands on an inode the first walk never saw. This is also what a link swapped in and
  // back out around the open itself looks like after the fact, which JS cannot time.
  const got = resolveArtifact({ path: f.rel }, roots, {
    beforeOpen: () => {
      renameSync(f.file, `${f.file}.old`);
      put(f.file, "inside, rewritten at a new inode");
    },
  });
  assert.deepEqual([got.ok, got.evidence], [false, "symlink"]);
  assert.match(got.reason, /changed/);
});

test("race: the file swapped for a FIFO is refused without blocking the open", { skip: IS_WINDOWS && "Windows has no FIFO that could take a file's place in a folder" }, () => {
  const f = raceFixture();
  const got = resolveArtifact({ path: f.rel }, roots, {
    beforeOpen: () => {
      unlinkSync(f.file);
      assert.equal(spawnSync("mkfifo", [f.file]).status, 0);
    },
  });
  assert.deepEqual([got.ok, got.evidence], [false, "not_regular"]);
});

test("race control: a seam that changes nothing still resolves and hashes", () => {
  const f = raceFixture();
  let called = 0;
  const got = resolveArtifact({ path: f.rel }, roots, { beforeOpen: () => (called += 1) });
  assert.equal(called, 1);
  assert.deepEqual([got.ok, got.sha256], [true, createHash("sha256").update("inside").digest("hex")]);
});

test("the hash streams from the fd: files larger than one chunk, at chunk edges, and empty, hash correctly", () => {
  const sizes = [0, 1, HASH_CHUNK_BYTES - 1, HASH_CHUNK_BYTES, HASH_CHUNK_BYTES + 1, Math.floor(3.5 * HASH_CHUNK_BYTES) + 7];
  for (const size of sizes) {
    const body = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1) body[i] = (i * 31 + 7) & 0xff;
    const name = `evidence/big-${size}.bin`;
    writeFileSync(join(workspace, name), body);
    const got = resolveArtifact({ path: name }, roots);
    assert.equal(got.ok, true, `${size}: ${got.reason}`);
    assert.equal(got.sha256, createHash("sha256").update(body).digest("hex"), `size ${size}`);
  }
  assert.ok(sizes.at(-1) > 3 * HASH_CHUNK_BYTES);
});

test("a top-level name starting with '..' (like '..notes') is inside the root; '..' and '../x' are not", () => {
  put(join(workspace, "..notes"), "notes");
  mkdirSync(join(workspace, "..cache"), { recursive: true });
  put(join(workspace, "..cache", "out.txt"), "cache");
  put(join(task, "..task-notes.md"), "task notes");
  for (const ref of [{ path: "..notes" }, { path: join(workspace, "..notes") }, { path: "..cache/out.txt" }, { path: "evidence/../..notes" }, { path: join(task, "..task-notes.md") }]) {
    const got = resolveArtifact(ref, roots);
    assert.equal(got.ok, true, `${JSON.stringify(ref)}: ${got.reason}`);
  }
  for (const ref of [{ path: ".." }, { path: "../x" }, { path: "../outside/secret.txt" }, { path: "..notes/../../outside/secret.txt" }, { path: join(workspace, "..") }, { path: join(task, "..", "x") }]) {
    const got = resolveArtifact(ref, roots);
    assert.deepEqual([got.ok, got.evidence], [false, "escapes"], JSON.stringify(ref));
  }
});
