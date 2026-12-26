// file.compile_latex (KAI-122 lane I): Tectonic as an external process. Unit tests for the
// helpers, the service against a fake runner (cache, coalescing, windows, limits, failures), the
// real Tectonic when it is installed (a sandboxed run that cannot read outside the root and
// writes nothing into it), and the method through a real kairosd.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { storageRootResolver } from "../dist/files-api/index.js";
import {
  BODY_BUDGET,
  cleanLog,
  createLatexService,
  findTectonic,
  isMainFile,
  LOG_MAX_BYTES,
  magicRoot,
  parseDepsFile,
  parseErrors,
  PDF_WINDOW_BYTES,
  registerLatex,
  runBounded,
  sandboxProfile,
  tailBytes,
} from "../dist/latex/index.js";
import { filesFixture, MACHINE } from "./files-helpers.mjs";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const registry = ksp.kspRegistry();
const human = { role: "desktop", readonly: false, binding: null };

function scratch(t, prefix = "latex-") {
  const parent = join(homedir(), "Library", "Caches", "kairos");
  mkdirSync(parent, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(parent, prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file under `dir` with its size and mtime, to prove a compile wrote nothing there. */
function snapshot(dir) {
  const out = [];
  const walk = (at, prefix) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path, rel);
      else {
        const info = statSync(path);
        out.push(`${rel}:${info.size}:${info.mtimeMs}`);
      }
    }
  };
  walk(dir, "");
  return out.sort();
}

// ---- helpers ----

test("cleanLog drops ANSI escapes and control characters, keeps tabs and newlines", () => {
  assert.equal(cleanLog("\u001b[31merror\u001b[0m: a\r\nb\u0007\tc\u0000"), "error: a\nb\tc");
});

test("tailBytes keeps the end, cut at a line start, and never splits a UTF-8 character", () => {
  assert.deepEqual(tailBytes("short", 100), { text: "short", truncated: false });
  const text = `${"x".repeat(50)}\nline two é\nline three`;
  const cut = tailBytes(text, 30);
  assert.equal(cut.truncated, true);
  assert.ok(Buffer.byteLength(cut.text) <= 30);
  assert.equal(cut.text, "line two é\nline three", "cut after the first newline of the tail");
  const accents = tailBytes("ééééé", 3);
  assert.ok(!accents.text.includes("\uFFFD"));
});

test("parseErrors reads located errors first, drops Tectonic's generic lines, dedupes and caps", () => {
  const log = [
    "note: Running TeX ...",
    "error: something bad happened inside XeTeX; its output follows:",
    "error: main.tex:3: Undefined control sequence",
    "error: main.tex:3: Undefined control sequence",
    "error: sub/part.tex:12: Missing $ inserted",
    "error: the XeTeX engine had an unrecoverable error",
    "error: failed to open bundle",
  ].join("\n");
  assert.deepEqual(parseErrors(log), [
    { file: "main.tex", line: 3, message: "Undefined control sequence" },
    { file: "sub/part.tex", line: 12, message: "Missing $ inserted" },
    { file: null, line: null, message: "failed to open bundle" },
  ]);
  const many = Array.from({ length: 50 }, (_, i) => `error: m.tex:${i + 1}: e`).join("\n");
  assert.equal(parseErrors(many).length, 20);
});

test("magicRoot finds % !TEX root in the first lines only", () => {
  assert.equal(magicRoot("% !TEX root = ../main.tex\n\\section{A}"), "../main.tex");
  assert.equal(magicRoot("%!tex root=main.tex"), "main.tex");
  assert.equal(magicRoot("\\documentclass{article}"), null);
  assert.equal(magicRoot(`${"\n".repeat(50)}% !TEX root = late.tex`), null);
});

test("parseDepsFile maps Tectonic's outdir-joined names back to the main folder", () => {
  // `resolve` gives this system's form of a folder (Windows: `C:\\w\\out`). Below it stands the name the document gave, with "/".
  const out = resolve("/w/out"), doc = resolve("/r/doc"), below = `${out}${sep}`;
  const text = `${below}main.pdf : ${join(doc, "main.tex")} \\\n  ${below}sub/part.tex \\\n  ${below}img/a\\ b.png \\\n  ${below}../shared/x.tex\n`;
  assert.deepEqual(parseDepsFile(text, out, doc), ["/r/doc/main.tex", "/r/doc/sub/part.tex", "/r/doc/img/a b.png", "/r/shared/x.tex"].map((path) => resolve(path)));
  assert.deepEqual(parseDepsFile("garbage", out, resolve("/r")), []);
});

test("parseDepsFile keeps unescaped spaces: Tectonic writes \"Application Support\" paths as they are", () => {
  const out = resolve("/S/Application Support/Kairos/cache/latex/work/1-a/out");
  const evidence = resolve("/S/Application Support/Kairos/tasks/KAI-1/evidence");
  const text = `${out}${sep}main.pdf ${out}${sep}main.log : ${join(evidence, "main.tex")} \\\n  ${out}${sep}sections/method one.tex\n`;
  assert.deepEqual(parseDepsFile(text, out, evidence), [join(evidence, "main.tex"), join(evidence, "sections", "method one.tex")]);
});

test("sandboxProfile denies writes and hidden reads, then allows the run's own folders back", () => {
  const profile = sandboxProfile({ read: ["/Users/u/repo"], write: ["/Users/u/cache/w"], hide: ["/Users/u", "/private/tmp"] });
  const lines = profile.trim().split("\n");
  assert.equal(lines[1], "(allow default)");
  assert.equal(lines[2], "(deny file-write*)");
  assert.match(lines[3], /^\(allow file-write\* \(subpath "\/Users\/u\/cache\/w"\)/);
  assert.equal(lines[4], '(deny file-read* (subpath "/Users/u") (subpath "/private/tmp"))');
  assert.match(lines[5], /\(subpath "\/Users\/u\/repo"\) \(subpath "\/Users\/u\/cache\/w"\)/);
  assert.match(lines[5], /\(literal "\/Users\/u"\)/);
  // sandbox-exec exists only on macOS, so the profile is never written on Windows, where a joined path has backslashes.
  if (!IS_WINDOWS) assert.match(lines[5], /\(literal "\/Users\/u\/cache"\)/);
  assert.ok(!profile.includes("shell"), "nothing in the profile mentions shell escape");
  assert.match(sandboxProfile({ read: ['/a"b'], write: [], hide: ["/a\"b"] }), /"\/a\\"b"/);
});

test("findTectonic: an explicit path, then PATH, then the fallback folders; null when none", async (t) => {
  const dir = scratch(t);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const fake = join(bin, IS_WINDOWS ? "tectonic.exe" : "tectonic"); // Only found here, never started.
  writeFileSync(fake, "#!/bin/sh\necho Tectonic 9.9.9\n");
  chmodSync(fake, 0o755);
  assert.equal(await findTectonic({ explicit: fake }), fake);
  assert.equal(await findTectonic({ explicit: join(dir, "missing") }), null);
  assert.equal(await findTectonic({ explicit: "relative/tectonic" }), null);
  assert.equal(await findTectonic({ explicit: undefined, path: ["/nonexistent", bin].join(delimiter), fallback: [] }), fake);
  assert.equal(await findTectonic({ explicit: undefined, path: "", fallback: [bin] }), fake);
  assert.equal(await findTectonic({ explicit: undefined, path: "", fallback: [join(dir, "none")] }), null);
});

test("runBounded kills the whole process group at the time limit and keeps only the output tail", async () => {
  // Each shell starts a second program that would hold the output open for 30 seconds: only its end lets the run finish.
  const env = IS_WINDOWS ? { SystemRoot: process.env.SystemRoot } : { PATH: "/usr/bin:/bin" };
  const shell = (unix, windows) => (IS_WINDOWS ? { command: process.env.ComSpec, args: ["/d", "/c", windows], cwd: "/", env } : { command: "/bin/sh", args: ["-c", unix], cwd: "/", env });
  const slow = await runBounded({ ...shell("echo started; sleep 30 & wait", "echo started& %SystemRoot%\\System32\\ping.exe -n 31 127.0.0.1"), timeoutMs: IS_WINDOWS ? 2_000 : 300 });
  assert.equal(slow.timedOut, true);
  if (!IS_WINDOWS) assert.equal(slow.signal, "SIGKILL"); // Windows has no signals: taskkill ends the tree, and the exit code says nothing more.
  assert.match(slow.output, /started/);
  assert.ok(slow.durationMs < 10_000);
  const loud = await runBounded({ ...shell("i=0; while [ $i -lt 4000 ]; do echo line-$i; i=$((i+1)); done", "for /L %i in (0,1,3999) do @echo line-%i"), timeoutMs: 10_000, captureBytes: 1000 });
  assert.equal(loud.code, 0);
  assert.equal(loud.outputTruncated, true);
  assert.ok(Buffer.byteLength(loud.output) <= 1000);
  assert.match(loud.output, /line-3999\r?\n$/);
  const missing = await runBounded({ command: "/nonexistent/tectonic", args: [], cwd: "/", env: {}, timeoutMs: 1000 });
  assert.equal(missing.spawnError, "ENOENT");
});

// ---- the service against a fake Tectonic ----

/** A fake runner: writes `<out>/<main>.pdf` and the deps file the way Tectonic 0.17 does. */
function fakeRunner({ pdfBytes = () => Buffer.from("%PDF-1.5 fake\n"), fail = () => null, deps = () => [], delayMs = 0 } = {}) {
  const calls = [];
  const run = async (options) => {
    if (options.args[0] === "--version") return { code: 0, signal: null, timedOut: false, output: "Tectonic 0.17.0\n", outputTruncated: false, durationMs: 1, spawnError: null };
    calls.push(options);
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const args = options.args;
    const out = args[args.indexOf("-o") + 1];
    const depsFile = args[args.indexOf("--makefile-rules") + 1];
    const main = args[args.length - 1];
    const failure = fail(main);
    if (failure !== null) return { code: 1, signal: null, timedOut: failure === "timeout", output: failure === "timeout" ? "note: Running TeX ...\n" : failure, outputTruncated: false, durationMs: 5, spawnError: null };
    const pdf = join(out, `${basename(main, ".tex")}.pdf`);
    writeFileSync(pdf, pdfBytes(main));
    writeFileSync(depsFile, `${pdf} : ${main} ${deps(main).map((name) => `\\\n  ${join(out, name)}`).join(" ")}\n`);
    return { code: 0, signal: null, timedOut: false, output: `note: Running TeX ...\nnote: Writing \`${pdf}\`\n`, outputTruncated: false, durationMs: 7, spawnError: null };
  };
  return { run, calls };
}

async function latexFixture(t, serviceOptions = {}) {
  const files = await filesFixture(t);
  const cacheDir = join(files.support, "cache", "latex");
  const service = createLatexService({
    resolver: storageRootResolver(files.store.storage, { support: files.support, machineId: MACHINE }),
    cacheDir,
    sandbox: false,
    findBinary: async () => "/fake/tectonic",
    ...serviceOptions,
  });
  const handlers = new HandlerRegistry();
  registerLatex(handlers, async () => service);
  const call = async (body) => {
    const problem = registry.validateBody("file.compile_latex", "request", body);
    if (problem !== null) throw new Error(`request fails the schema: ${JSON.stringify(problem)}`);
    const answer = await handlers.get("file.compile_latex").handler(human, body);
    const violation = registry.validateBody("file.compile_latex", "response", answer);
    if (violation !== null) throw new Error(`response fails the schema: ${JSON.stringify(violation)} ${JSON.stringify(answer).slice(0, 400)}`);
    assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= BODY_BUDGET, "the body stays under the budget");
    return answer;
  };
  return { ...files, cacheDir, service, call };
}

const decode = (answer) => Buffer.from(answer.pdf.data_base64, "base64");
/** A minimal main file; `tag` makes each one's content distinct. */
const doc = (tag) => `\\documentclass{article}\n\\begin{document}\n${tag}\n\\end{document}\n`;

test("compile: a PDF in one window, the inputs hashed, a second open answered from the cache", async (t) => {
  const runner = fakeRunner({ deps: () => ["sub/part.tex"] });
  const f = await latexFixture(t, { run: runner.run });
  mkdirSync(join(f.worktree, "doc", "sub"), { recursive: true });
  writeFileSync(join(f.worktree, "doc", "main.tex"), "\\documentclass{article}\\begin{document}\\input{sub/part}\\end{document}\n");
  writeFileSync(join(f.worktree, "doc", "sub", "part.tex"), "one\n");
  const before = snapshot(f.worktree);
  const first = await f.call({ root: f.roots.workspace, path: "doc/main.tex" });
  assert.equal(first.status, "compiled");
  assert.equal(first.cached, false);
  assert.equal(first.main_path, "doc/main.tex");
  assert.deepEqual(first.engine, { name: "tectonic", version: "0.17.0" });
  assert.match(first.output_id, /^[0-9a-f]{64}$/);
  assert.equal(decode(first).toString(), "%PDF-1.5 fake\n");
  assert.equal(first.pdf.eof, true);
  assert.match(first.log, /Running TeX/);
  assert.ok(!first.log.includes(f.cacheDir), "the run's private folder is not in the log");
  assert.match(first.log, /Writing `main\.pdf`/);
  assert.equal(runner.calls.length, 1);
  const call = runner.calls[0];
  assert.equal(call.cwd, join(f.worktree, "doc"), "the main file compiles from its own folder");
  assert.ok(call.args.includes("--untrusted"));
  assert.ok(!call.args.some((arg) => /shell-escape/.test(arg)));
  assert.ok(call.args[call.args.indexOf("-o") + 1].startsWith(join(f.cacheDir, "work")), "outputs go to the cache, not the root");
  assert.deepEqual(snapshot(f.worktree), before, "nothing was written into the worktree");

  const again = await f.call({ root: f.roots.workspace, path: "doc/main.tex" });
  assert.equal(again.cached, true);
  assert.equal(again.output_id, first.output_id);
  assert.equal(runner.calls.length, 1, "an unchanged document does not run Tectonic again");

  // An \input file changes: a new run and a new id.
  writeFileSync(join(f.worktree, "doc", "sub", "part.tex"), "two\n");
  const changed = await f.call({ root: f.roots.workspace, path: "doc/main.tex" });
  assert.equal(changed.cached, false);
  assert.notEqual(changed.output_id, first.output_id);
  assert.equal(runner.calls.length, 2);
  // Recompile (force) runs again even with nothing changed.
  const forced = await f.call({ root: f.roots.workspace, path: "doc/main.tex", force: true });
  assert.equal(forced.cached, false);
  assert.equal(runner.calls.length, 3);
  assert.equal(forced.output_id, changed.output_id, "the same inputs give the same id");
  // The work folders are gone.
  assert.deepEqual(readdirSync(join(f.cacheDir, "work")), []);
});

test("compile: the cache survives a new service (a kairosd restart)", async (t) => {
  const runner = fakeRunner();
  const f = await latexFixture(t, { run: runner.run });
  writeFileSync(join(f.worktree, "a.tex"), doc("x"));
  const first = await f.call({ root: f.roots.workspace, path: "a.tex" });
  const second = createLatexService({ resolver: storageRootResolver(f.store.storage, { support: f.support, machineId: MACHINE }), cacheDir: f.cacheDir, sandbox: false, findBinary: async () => "/fake/tectonic", run: runner.run });
  const answer = await second.compile({ root: f.roots.workspace, path: "a.tex" });
  assert.equal(answer.cached, true);
  assert.equal(answer.output_id, first.output_id);
  assert.equal(runner.calls.length, 1);
});

test("compile: concurrent opens of one file share one run; the gate holds other files", async (t) => {
  const runner = fakeRunner({ delayMs: 150 });
  const f = await latexFixture(t, { run: runner.run, maxConcurrent: 1 });
  writeFileSync(join(f.worktree, "a.tex"), doc("a"));
  writeFileSync(join(f.worktree, "b.tex"), doc("b"));
  const answers = await Promise.all([
    f.call({ root: f.roots.workspace, path: "a.tex" }),
    f.call({ root: f.roots.workspace, path: "a.tex" }),
    f.call({ root: f.roots.workspace, path: "a.tex", force: true }),
    f.call({ root: f.roots.workspace, path: "b.tex" }),
  ]);
  assert.deepEqual(answers.map((a) => a.status), ["compiled", "compiled", "compiled", "compiled"]);
  assert.equal(new Set(answers.slice(0, 3).map((a) => a.output_id)).size, 1);
  assert.equal(runner.calls.length, 2, "one run for a.tex, one for b.tex");
});

test("compile: a large PDF arrives in windows that pass output_id back; each body fits the KSP cap", async (t) => {
  const big = Buffer.alloc(PDF_WINDOW_BYTES * 2 + 1234);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 31) & 0xff;
  const runner = fakeRunner({ pdfBytes: () => big });
  const f = await latexFixture(t, { run: runner.run });
  writeFileSync(join(f.worktree, "big.tex"), doc("x"));
  const first = await f.call({ root: f.roots.workspace, path: "big.tex" });
  assert.equal(first.pdf.size, big.length);
  assert.equal(first.pdf.eof, false);
  const parts = [decode(first)];
  let offset = parts[0].length;
  while (true) {
    const next = await f.call({ root: f.roots.workspace, path: "big.tex", output_id: first.output_id, offset });
    assert.equal(next.log, "", "later windows leave the log out");
    parts.push(decode(next));
    offset += parts.at(-1).length;
    if (next.pdf.eof) break;
  }
  assert.equal(runner.calls.length, 1);
  assert.ok(Buffer.concat(parts).equals(big));
  assert.equal(first.pdf.sha256, `sha256:${(await import("node:crypto")).createHash("sha256").update(big).digest("hex")}`);
  await assert.rejects(f.call({ root: f.roots.workspace, path: "big.tex", output_id: "0".repeat(64) }), (e) => e.error.code === "E_NOT_FOUND" && e.error.details.reason === "output_gone");
  await assert.rejects(f.call({ root: f.roots.workspace, path: "big.tex", output_id: first.output_id, offset: big.length + 1 }), (e) => e.error.code === "E_INVALID_ARGUMENT");
  // Another file cannot borrow this output.
  writeFileSync(join(f.worktree, "other.tex"), doc("y"));
  await assert.rejects(f.call({ root: f.roots.workspace, path: "other.tex", output_id: first.output_id }), (e) => e.error.details.reason === "output_gone");
});

test("compile: errors give a failed answer with the log and parsed errors, and are not cached", async (t) => {
  let broken = true;
  const runner = fakeRunner({ fail: () => (broken ? "note: Running TeX ...\nerror: main.tex:3: Undefined control sequence\nerror: the XeTeX engine had an unrecoverable error\n" : null) });
  const f = await latexFixture(t, { run: runner.run });
  writeFileSync(join(f.worktree, "main.tex"), "\\documentclass{article}\n");
  const failed = await f.call({ root: f.roots.workspace, path: "main.tex" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "errors");
  assert.equal(failed.message, "LaTeX stopped with 1 error.");
  assert.equal(failed.pdf, null);
  assert.equal(failed.output_id, null);
  assert.deepEqual(failed.errors, [{ file: "main.tex", line: 3, message: "Undefined control sequence" }]);
  assert.match(failed.log, /Undefined control sequence/);
  broken = false;
  const fixed = await f.call({ root: f.roots.workspace, path: "main.tex" });
  assert.equal(fixed.status, "compiled", "a failure is not served from the cache");
  assert.equal(runner.calls.length, 2);
});

test("compile: a timeout and an oversized PDF fail plainly", async (t) => {
  const timeout = fakeRunner({ fail: () => "timeout" });
  const f = await latexFixture(t, { run: timeout.run });
  writeFileSync(join(f.worktree, "slow.tex"), doc("x"));
  const slow = await f.call({ root: f.roots.workspace, path: "slow.tex" });
  assert.equal(slow.status, "failed");
  assert.equal(slow.reason, "timeout");
  assert.equal(slow.message, "LaTeX did not finish within 90 seconds and was stopped.");

  const large = fakeRunner({ pdfBytes: () => Buffer.alloc(2_000) });
  const g = await latexFixture(t, { run: large.run, maxPdfBytes: 1_000 });
  writeFileSync(join(g.worktree, "big.tex"), doc("x"));
  const big = await g.call({ root: g.roots.workspace, path: "big.tex" });
  assert.equal(big.status, "failed");
  assert.equal(big.reason, "output_too_large");
  assert.equal(big.pdf, null);
});

test("compile: a missing Tectonic answers unavailable with a plain message; a non-.tex path is not compiled", async (t) => {
  const f = await latexFixture(t, { findBinary: async () => null });
  writeFileSync(join(f.worktree, "main.tex"), doc("x"));
  const missing = await f.call({ root: f.roots.workspace, path: "main.tex" });
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.reason, "tectonic_missing");
  assert.match(missing.message, /Tectonic is not installed/);
  writeFileSync(join(f.worktree, "notes.md"), "# x\n");
  const md = await f.call({ root: f.roots.workspace, path: "notes.md" });
  assert.equal(md.reason, "not_tex");
});

test("compile: path rules match file.read (traversal, .git, missing, a directory, a symlink out of the root)", async (t) => {
  const runner = fakeRunner();
  const f = await latexFixture(t, { run: runner.run });
  const code = (expected) => (error) => error?.error?.code === expected;
  await assert.rejects(f.call({ root: f.roots.workspace, path: "../x.tex" }), code("E_PATH_TRAVERSAL"));
  await assert.rejects(f.call({ root: f.roots.workspace, path: ".git/x.tex" }), code("E_PATH_TRAVERSAL"));
  await assert.rejects(f.call({ root: f.roots.workspace, path: "nope.tex" }), code("E_NOT_FOUND"));
  mkdirSync(join(f.worktree, "dir.tex"));
  await assert.rejects(f.call({ root: f.roots.workspace, path: "dir.tex" }), code("E_INVALID_ARGUMENT"));
  const outside = join(f.base, "outside.tex");
  writeFileSync(outside, "x\n");
  (await import("node:fs")).symlinkSync(outside, join(f.worktree, "link.tex"));
  await assert.rejects(f.call({ root: f.roots.workspace, path: "link.tex" }), code("E_PATH_SYMLINK"));
  // A % !TEX root that leaves the root is refused too.
  writeFileSync(join(f.worktree, "chapter.tex"), "% !TEX root = ../../outside.tex\n");
  await assert.rejects(f.call({ root: f.roots.workspace, path: "chapter.tex" }), code("E_PATH_TRAVERSAL"));
  assert.equal(runner.calls.length, 0);
});

test("compile: % !TEX root compiles the named main file and reports it", async (t) => {
  const runner = fakeRunner();
  const f = await latexFixture(t, { run: runner.run });
  mkdirSync(join(f.worktree, "paper", "chapters"), { recursive: true });
  writeFileSync(join(f.worktree, "paper", "main.tex"), doc("main"));
  writeFileSync(join(f.worktree, "paper", "chapters", "one.tex"), "% !TEX root = ../main.tex\n\\section{One}\n");
  const answer = await f.call({ root: f.roots.workspace, path: "paper/chapters/one.tex" });
  assert.equal(answer.path, "paper/chapters/one.tex");
  assert.equal(answer.main_path, "paper/main.tex");
  assert.equal(runner.calls[0].args.at(-1), join(f.worktree, "paper", "main.tex"));
  assert.equal(runner.calls[0].cwd, join(f.worktree, "paper"));
});

test("compile: a part without \\documentclass or % !TEX root is not run; it says how to compile its document", async (t) => {
  const runner = fakeRunner();
  const f = await latexFixture(t, { run: runner.run });
  writeFileSync(join(f.worktree, "chapter.tex"), "\\section{Two}\n% \\documentclass{article} in a comment does not count\n");
  const answer = await f.call({ root: f.roots.workspace, path: "chapter.tex" });
  assert.equal(answer.status, "unavailable");
  assert.equal(answer.reason, "not_main");
  assert.match(answer.message, /% !TEX root/);
  assert.equal(runner.calls.length, 0);
});

test("isMainFile: an uncommented \\documentclass or \\documentstyle", () => {
  assert.equal(isMainFile("\\documentclass[11pt]{article}"), true);
  assert.equal(isMainFile("% header\n  \\documentstyle{article}"), true);
  assert.equal(isMainFile("% \\documentclass{article}\n\\section{A}"), false);
  assert.equal(isMainFile("\\section{A}"), false);
});

test("compile: task-folder roots work the same way", async (t) => {
  const runner = fakeRunner();
  const f = await latexFixture(t, { run: runner.run });
  const folder = join(f.support, "tasks", f.key, "evidence");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "report.tex"), doc("x"));
  const answer = await f.call({ root: f.roots.task, path: "evidence/report.tex" });
  assert.equal(answer.status, "compiled");
});

test("compile: a log over the cap keeps its tail", async (t) => {
  const huge = `${"filler line\n".repeat(20_000)}error: main.tex:9: Last error\n`;
  const runner = fakeRunner({ fail: () => huge });
  const f = await latexFixture(t, { run: runner.run });
  writeFileSync(join(f.worktree, "main.tex"), doc("x"));
  const answer = await f.call({ root: f.roots.workspace, path: "main.tex" });
  assert.equal(answer.log_truncated, true);
  assert.ok(Buffer.byteLength(answer.log) <= LOG_MAX_BYTES);
  assert.match(answer.log, /Last error/);
});

// ---- the real Tectonic ----

const tectonic = await findTectonic();
const realOnly = { skip: tectonic === null ? "tectonic is not installed" : false, timeout: 180_000 };

test("real Tectonic: \\input resolves inside the root, the sandbox hides files outside it, and the root is untouched", realOnly, async (t) => {
  const f = await latexFixture(t, { findBinary: async () => tectonic, sandbox: process.platform === "darwin", run: undefined });
  mkdirSync(join(f.worktree, "doc", "sub"), { recursive: true });
  writeFileSync(join(f.worktree, "doc", "main.tex"), "\\documentclass{article}\n\\begin{document}\nHello $E=mc^2$. \\input{sub/part}\n\\end{document}\n");
  writeFileSync(join(f.worktree, "doc", "sub", "part.tex"), "Included part.\n");
  const before = snapshot(f.worktree);
  const ok = await f.call({ root: f.roots.workspace, path: "doc/main.tex" });
  assert.equal(ok.status, "compiled", ok.log);
  assert.equal(decode(ok).subarray(0, 5).toString(), "%PDF-");
  assert.match(ok.engine.version, /^\d+\.\d+/);
  const again = await f.call({ root: f.roots.workspace, path: "doc/main.tex" });
  assert.equal(again.cached, true);
  // A secret beside the root (under the home folder) cannot be read into the PDF.
  const secretDir = scratch(t, "latex-secret-");
  writeFileSync(join(secretDir, "secret.tex"), "TOPSECRET\n");
  writeFileSync(join(f.worktree, "doc", "steal.tex"), `\\documentclass{article}\n\\begin{document}\n\\input{${join(secretDir, "secret.tex")}}\n\\end{document}\n`);
  const steal = await f.call({ root: f.roots.workspace, path: "doc/steal.tex" });
  if (process.platform === "darwin") {
    assert.equal(steal.status, "failed", "the sandbox refused the read");
    assert.equal(steal.pdf, null);
  }
  // A broken document: failed, with the error line.
  writeFileSync(join(f.worktree, "doc", "bad.tex"), "\\documentclass{article}\n\\begin{document}\nHello \\undefinedmacro{x}\n\\end{document}\n");
  const bad = await f.call({ root: f.roots.workspace, path: "doc/bad.tex" });
  assert.equal(bad.status, "failed");
  assert.ok(bad.errors.some((e) => e.line === 3 && /Undefined control sequence/.test(e.message)), JSON.stringify(bad.errors));
  // Only the three .tex files written above were added; no .aux, .log or .pdf landed in the root.
  const added = snapshot(f.worktree).filter((line) => !before.includes(line)).map((line) => line.split(":")[0]);
  assert.deepEqual(added.sort(), ["doc/bad.tex", "doc/steal.tex"]);
});

test("real Tectonic: a root with a space in its path (task folders live under Application Support) answers from the cache", realOnly, async (t) => {
  const base = scratch(t, "latex-space-");
  const root = join(base, "Application Support", "tasks", "KAI-1");
  mkdirSync(join(root, "paper", "sec tions"), { recursive: true });
  writeFileSync(join(root, "paper", "main.tex"), "\\documentclass{article}\n\\begin{document}\nSpace. \\input{sec tions/part}\n\\end{document}\n");
  writeFileSync(join(root, "paper", "sec tions", "part.tex"), "One.\n");
  const service = createLatexService({ resolver: { resolve: async () => ({ kind: "task", path: root, readOnly: false }) }, cacheDir: join(base, "Application Support", "cache", "latex"), findBinary: async () => tectonic, sandbox: process.platform === "darwin" });
  const body = { root: { kind: "task", task_id: "01a243c0-0000-7000-8000-000000000001" }, path: "paper/main.tex" };
  const first = await service.compile(body);
  assert.equal(first.status, "compiled", first.log);
  const again = await service.compile(body);
  assert.equal(again.cached, true, "the second open answers from the cache");
  assert.equal(again.output_id, first.output_id);
  writeFileSync(join(root, "paper", "sec tions", "part.tex"), "Two.\n");
  const changed = await service.compile(body);
  assert.equal(changed.cached, false, "a changed \\input file under a spaced folder recompiles");
  assert.notEqual(changed.output_id, first.output_id);
});

// ---- through a real kairosd ----

test("kairosd serves file.compile_latex on the desktop role and caches under <support>/cache/latex", { timeout: 180_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const project = await c.request("project.create", { command_id: uuidv7(), name: "LaTeX wire" });
  assert.equal(project.ok, true, JSON.stringify(project));
  const root = { kind: "project", project_id: project.body.project_id };
  const folder = join(support, "projects", project.body.project_id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "note.tex"), "\\documentclass{article}\n\\begin{document}\nWire.\n\\end{document}\n");
  const answer = await c.request("file.compile_latex", { root, path: "note.tex" });
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 400));
  if (tectonic === null) {
    assert.equal(answer.body.status, "unavailable");
  } else {
    assert.equal(answer.body.status, "compiled", answer.body.log);
    assert.ok(readdirSync(join(support, "cache", "latex", "out")).length === 1);
  }
  const traversal = await c.request("file.compile_latex", { root, path: "../../run/ksp.token" });
  assert.equal(traversal.error.code, "E_PATH_TRAVERSAL");
  assert.deepEqual(c.violations, []);
  assert.ok(dirname(folder));
});
