// M7-C1 and M7-C2 at the package level (docs/modules/m7-library.md section 11): the blob store
// names blobs by their SHA-256, writes atomically, shares one blob for equal bytes, and repairs a
// corrupt blob; plus the section 6 secret and source gates.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { BlobStore, isBinary, mediaTypeFor, redactSecrets, refusedSource, scanSecrets, unsafeName } from "@kairos/library";

let root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "kairos-library-store-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("put names the blob by its SHA-256 under sha256/<2>/<digest>, 0600, and leaves no staging file", async () => {
  const store = new BlobStore(join(root, "a", "artifacts"));
  const bytes = Buffer.from("# Plan\n\nship it\n");
  const put = await store.put(bytes);
  assert.equal(put.hash, digest(bytes));
  assert.equal(put.size, bytes.byteLength);
  assert.equal(put.existed, false);
  assert.equal(put.path, join(root, "a", "artifacts", "sha256", put.hash.slice(0, 2), put.hash));
  assert.deepEqual(await readFile(put.path), bytes);
  // Windows has no file modes: the support folder in the user's profile keeps other accounts out there.
  if (!IS_WINDOWS) assert.equal((await stat(put.path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(store.staging), []);
  assert.equal(await store.verify(put.hash), "ok");
  assert.equal(await store.verify(put.hash, bytes.byteLength + 1), "mismatch");
});

test("equal bytes share one blob; different bytes get another", async () => {
  const store = new BlobStore(join(root, "b"));
  const first = await store.put(Buffer.from("same"));
  const second = await store.put(Buffer.from("same"));
  const other = await store.put(Buffer.from("different"));
  assert.equal(second.existed, true);
  assert.equal(second.path, first.path);
  assert.notEqual(other.hash, first.hash);
  const blobs = (await readdir(join(root, "b", "sha256"), { recursive: true })).filter((p) => p.length > 3);
  assert.equal(blobs.length, 2);
});

test("a corrupt or missing blob is reported, and put repairs a corrupt one through the atomic path", async () => {
  const store = new BlobStore(join(root, "c"));
  const bytes = Buffer.from("evidence bytes");
  const put = await store.put(bytes);
  await writeFile(put.path, "tampered");
  assert.equal(await store.verify(put.hash), "mismatch");
  const again = await store.put(bytes);
  assert.equal(again.existed, false);
  assert.equal(again.repaired, true);
  assert.equal(await store.verify(put.hash), "ok");
  await rm(put.path);
  assert.equal(await store.verify(put.hash), "missing");
  assert.equal(await store.verify("not-a-digest"), "missing");
});

test("read honours a byte limit, and cleanStaging removes only old temp files", async () => {
  const store = new BlobStore(join(root, "d"));
  const put = await store.put(Buffer.alloc(1000, 65));
  assert.equal((await store.read(put.hash, 10)).byteLength, 10);
  assert.equal((await store.read(put.hash)).byteLength, 1000);
  await mkdir(store.staging, { recursive: true });
  await writeFile(join(store.staging, "old.tmp"), "x");
  await writeFile(join(store.staging, "new.tmp"), "x");
  const past = new Date(Date.now() - 2 * 3_600_000);
  await utimes(join(store.staging, "old.tmp"), past, past);
  assert.equal(await store.cleanStaging(), 1);
  assert.deepEqual(await readdir(store.staging), ["new.tmp"]);
});

test("unsafeName refuses absolute, traversal, backslash, empty, control, and over-long names", () => {
  for (const ok of ["plan.md", "mockups/login.html", "evidence/run 1/out.txt", "a".repeat(255)]) assert.equal(unsafeName(ok), null, ok);
  for (const bad of ["", "/etc/passwd", "../up", "a/../b", "a/./b", "a//b", "a\\b", "a\nb", "a".repeat(256), 7]) assert.notEqual(unsafeName(bad), null, String(bad));
});

test("on Windows unsafeName also refuses names of streams and devices, and names that no file can have (KWB-08)", () => {
  for (const ok of ["plan.md", "evidence/run 1/out.txt", ".hidden", "console.log", "nullable/aux1.md", "a~1.txt"]) assert.equal(unsafeName(ok, "win32"), null, ok);
  for (const bad of ["plan.md:notes", "C:plan.md", "what?.md", "nul", "docs/CON.md", "aux", "com1.txt", "docs./plan.md", "plan.md ", "a|b"]) {
    assert.notEqual(unsafeName(bad, "win32"), null, bad);
    assert.equal(unsafeName(bad, "linux"), null, `${bad} is a file name like any other elsewhere`);
  }
});

test("mediaTypeFor infers from the extension", () => {
  assert.equal(mediaTypeFor("notes/plan.md"), "text/markdown");
  assert.equal(mediaTypeFor("shot.PNG"), "image/png");
  assert.equal(mediaTypeFor("mock.html"), "text/html");
  assert.equal(mediaTypeFor("noext"), "application/octet-stream");
  assert.equal(mediaTypeFor(".hidden"), "application/octet-stream");
});

// Secret-shaped values are assembled at run time so this file never holds a scannable literal.
const fake = {
  github: "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8",
  aws: "AKIA" + "Q3EXAMPLE7KEY2ZZ",
  anthropic: "sk-" + "ant-" + "api03-abcdefghijklmnopqrstuvwxyz012345",
  pem: "-----BEGIN " + "RSA PRIVATE KEY-----",
  slack: "xox" + "b-1234567890-abcdefghij",
  url: "https://deploy:" + "hunter2hunter2" + "@example.com/repo.git",
  assignment: "pass" + "word = " + "Tr0ub4dor&3xyz",
  kairos: "KAIROS_REPORT_" + "TOKEN=" + "0123456789abcdef",
};

test("scanSecrets finds each rule, reports rule IDs and line numbers, and never the matched text", () => {
  const text = Object.values(fake).join("\n");
  const findings = scanSecrets(text);
  const rules = new Set(findings.map((f) => f.rule));
  for (const rule of ["github_token", "aws_access_key", "anthropic_key", "private_key", "slack_token", "url_credentials", "secret_assignment", "kairos_token"]) assert.ok(rules.has(rule), rule);
  assert.equal(findings.find((f) => f.rule === "github_token").line, 1);
  assert.equal(findings.find((f) => f.rule === "kairos_token").line, 8);
  for (const finding of findings) assert.deepEqual(Object.keys(finding).sort(), ["line", "rule"]);
  assert.ok(!JSON.stringify(findings).includes(fake.github));
});

test("scanSecrets ignores placeholders and ordinary prose", () => {
  const clean = [
    "password: <your password>",
    "api_key=${API_KEY}",
    "secret = ********",
    "token = xxxxxxxx",
    "The password field must be at least 8 characters.",
    "See https://example.com/docs and ssh git@github.com:org/repo.git",
    "sha256 3f786850e387550fdab836ed7e6dc881de23001b",
  ].join("\n");
  assert.deepEqual(scanSecrets(clean), []);
});

test("scanSecrets reads binary content through a latin1 view", () => {
  const bytes = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(fake.aws), Buffer.from([0])]);
  assert.equal(isBinary(bytes), true);
  assert.deepEqual(scanSecrets(bytes).map((f) => f.rule), ["aws_access_key"]);
});

test("redactSecrets replaces each hit and leaves a clean scan", () => {
  const text = `token ${fake.github}\n${fake.assignment}\nkeep this line\n`;
  const redacted = redactSecrets(text);
  assert.match(redacted, /\[REDACTED:github_token\]/);
  assert.match(redacted, /\[REDACTED:secret_assignment\]/);
  assert.match(redacted, /keep this line/);
  assert.deepEqual(scanSecrets(redacted), []);
});

test("refusedSource refuses Kairos internals and credential paths, and allows task and project folders", () => {
  const support = "/Users/me/Library/Application Support/Kairos";
  assert.equal(refusedSource(`${support}/tasks/KAI-1/evidence/shot.png`, support), null);
  assert.equal(refusedSource(`${support}/projects/p/plan.md`, support), null);
  assert.equal(refusedSource("/Users/me/code/app/README.md", support), null);
  assert.equal(refusedSource(`${support}/run/ksp.token`, support)?.reason, "support_internal");
  assert.equal(refusedSource(`${support}/kairos.db`, support)?.reason, "support_internal");
  assert.equal(refusedSource(`${support}/snapshots/s.bin`, support)?.reason, "support_internal");
  for (const path of ["/Users/me/.ssh/config", "/Users/me/.aws/config", "/Users/me/app/.env", "/Users/me/app/.env.local", "/Users/me/app/server.pem", "/Users/me/id_ed25519.pub", "/Users/me/.netrc", "/Users/me/.config/gcloud/creds.json", "/Users/me/app/credentials.json"]) {
    assert.equal(refusedSource(path, support)?.reason, "credential_path", path);
  }
});

test("on Windows refusedSource knows the other names of the same file (KWB-08)", () => {
  const home = "C:\\Users\\me", support = `${home}\\AppData\\Local\\Kairos`;
  const reason = (path) => refusedSource(path, support, "win32")?.reason ?? null;
  for (const path of [`${support}\\tasks\\KAI-1\\evidence\\shot.png`, `${support}\\Projects\\p\\plan.md`, `${home}\\code\\app\\README.md`, "D:/work/app/README.md", "\\\\server\\share\\app\\README.md"]) assert.equal(reason(path), null, path);
  for (const path of [`${support}\\run\\ksp.token`, `${support}/run/ksp.token`, support.toUpperCase() + "\\kairos.db", `${support}\\tasks\\..\\kairos.db`]) assert.equal(reason(path), "support_internal", path);
  for (const path of [
    `${home}\\.ssh\\config`, "C:/Users/me/.ssh/config", `${home}\\.SSH\\config`, `${home}\\app\\.env`, `${home}\\app\\.env::$DATA`, `${home}\\app\\notes.txt:hidden`,
    `\\\\?\\${home}\\notes.txt`, `\\\\.\\${home}\\notes.txt`, `//?/${home}/notes.txt`, `${home}\\.config\\gcloud\\creds.json`, `${home}\\AppData\\Roaming\\gcloud\\creds.db`, `${home}\\AppData\\Local\\Microsoft\\Credentials\\1F`, "notes.txt",
  ]) assert.equal(reason(path), "credential_path", path);
});
