// M4-C2 (runtime validation), M4-C3 (schemas, registry, and types agree),
// M4-C12 (unknown fields ignored) at the library, and the M4 section 10
// envelope equivalence with pty/v1.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp, pty, SCHEMA_KEYWORDS } from "@kairos/ksp";

const registry = new ksp.KspRegistry();
const fixtures = ksp.loadFixtures();
const GENERATED = fileURLToPath(new URL("../src/ksp/types.generated.ts", import.meta.url));

function copySchemas(t) {
  const dir = mkdtempSync(join(tmpdir(), "ksp-v1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(ksp.KSP_SCHEMA_DIR, dir, { recursive: true });
  return dir;
}

/** One throwaway copy per loop step, removed before the next: a per-row copy kept to the end of the test held about 3 GB, and a killed run leaked it all (KAI-156). */
function withSchemaCopy(fn) {
  const dir = mkdtempSync(join(tmpdir(), "ksp-v1-"));
  try {
    cpSync(ksp.KSP_SCHEMA_DIR, dir, { recursive: true });
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("M4-C2: every registry row with a body has at least 1 valid and 2 invalid fixtures per direction", () => {
  for (const row of registry.rows) {
    for (const direction of ["request", "response", "event"]) {
      if (registry.refFor(row, direction) === null) continue;
      const valid = fixtures.valid.filter((f) => f.type === row.type && f.direction === direction).length;
      const invalid = fixtures.invalid.filter((f) => f.type === row.type && f.direction === direction).length;
      assert.ok(valid >= 1, `${row.type} ${direction}: ${valid} valid`);
      assert.ok(invalid >= 2, `${row.type} ${direction}: ${invalid} invalid`);
    }
  }
});

test("M4-C2: valid fixtures pass and re-encode equal under RFC 8785; invalid ones fail at their own pointer and keyword", () => {
  assert.deepEqual(ksp.checkFixtures(registry, fixtures), []);
});

test("M4-C2 negative control: with the validator disabled, the invalid-fixture check fails", () => {
  const disabled = new ksp.KspRegistry(undefined, { validate: false });
  const failures = ksp.checkFixtures(disabled, fixtures);
  assert.equal(failures.length, fixtures.invalid.length, "every invalid fixture is reported as accepted");
  assert.ok(failures.every((line) => line.endsWith("invalid fixture accepted")));
});

test("RFC 8785: members sort by UTF-16 code units, numbers use ECMAScript form, and input_hash ignores command_id", () => {
  assert.equal(ksp.canonicalize({ b: 1, a: [true, null, "é"], "€": 1, "😀": 2, c: 1e21, d: 0.000001 }), '{"a":[true,null,"é"],"b":1,"c":1e+21,"d":0.000001,"€":1,"😀":2}');
  assert.equal(ksp.inputHash({ command_id: "x", a: 1 }), ksp.inputHash({ a: 1, command_id: "y" }));
  assert.match(ksp.inputHash({ a: 1 }), /^[0-9a-f]{64}$/);
});

test("M4-C3: the registry, the schema files, and the generated types agree", () => {
  assert.deepEqual(registry.problems(), []);
  const committed = readFileSync(GENERATED, "utf8");
  assert.equal(committed, ksp.generateTypes(registry), "types.generated.ts is current; run node packages/ksp/scripts/gen-types.mjs");
  for (const row of registry.rows) {
    for (const direction of ["request", "response", "event"]) {
      const ref = registry.refFor(row, direction);
      if (ref === null) continue;
      const name = ksp.typeName(ref.split("#/$defs/")[1]);
      assert.match(committed, new RegExp(`^export type ${name} = `, "m"), `${row.type} ${direction} has a generated type`);
      // Variant rows of one type (M4 section 5.2) share one key whose type is the union of theirs.
      assert.match(committed, new RegExp(`^  "${row.type.replaceAll(".", "\\.")}": (?:\\w+ \\| )*${name}(?: \\| \\w+)*;$`, "m"), `${row.type} ${direction} is in the type map`);
    }
  }
  assert.deepEqual(new ksp.KspRegistry().rows.map((r) => r.type), [...ksp.KSP_MESSAGE_TYPES], "the generated type list matches messages.json");
});

test("M4-C3: zero unknown keywords, and the validator refuses a schema that uses one", (t) => {
  assert.equal(SCHEMA_KEYWORDS.size, 25, "M4 section 10 lists 25 keywords");
  const dir = copySchemas(t);
  const file = join(dir, "identity.schema.json");
  const schema = JSON.parse(readFileSync(file, "utf8"));
  schema.$defs["task.get.request"].properties.task_id.format = "uuid";
  writeFileSync(file, JSON.stringify(schema));
  assert.throws(() => new ksp.KspRegistry(dir), /unsupported schema keyword "format"/);
});

test("M4-C3: deleting any one schema file makes the parity check fail", () => {
  const names = readdirSync(ksp.KSP_SCHEMA_DIR).filter((n) => n.endsWith(".schema.json"));
  assert.ok(names.length >= 8, `${names.length} schema files`);
  for (const name of names) {
    withSchemaCopy((dir) => {
      rmSync(join(dir, name));
      assert.throws(() => new ksp.KspRegistry(dir), /inconsistent|not loaded|does not resolve/, `deleting ${name}`);
    });
  }
});

test("M4-C3: deleting any one message schema definition makes the parity check fail", (t) => {
  // One copy for all rows: each step changes one file and puts it back. A copy per row took 9 of the 10 minutes that a file may run on a Windows PC (KWB-08).
  const dir = copySchemas(t);
  for (const row of registry.rows) {
    for (const direction of ["request", "response", "event"]) {
      const ref = registry.refFor(row, direction);
      if (ref === null) continue;
      const [name, def] = ref.split("#/$defs/");
      const file = join(dir, name);
      const text = readFileSync(file, "utf8");
      const schema = JSON.parse(text);
      assert.ok(schema.$defs[def], `${def} is there before the step`);
      delete schema.$defs[def];
      writeFileSync(file, JSON.stringify(schema));
      assert.throws(() => new ksp.KspRegistry(dir), /does not resolve/, `${row.type} ${direction}`);
      writeFileSync(file, text);
    }
  }
  new ksp.KspRegistry(dir); // Whole again, so every refusal above came from its own step.
});

test("M4-C3: a Mutation row whose schema stops requiring command_id fails the parity check", (t) => {
  const dir = copySchemas(t);
  const file = join(dir, "identity.schema.json");
  const schema = JSON.parse(readFileSync(file, "utf8"));
  schema.$defs["project.create.request"].required = [];
  writeFileSync(file, JSON.stringify(schema));
  assert.throws(() => new ksp.KspRegistry(dir), /must require command_id/);
});

test("M4-C3: the registry marks exactly the M4 section 5.4 compatibility core", () => {
  assert.deepEqual(registry.rows.filter((r) => r.core).map((r) => r.type).sort(), [...ksp.COMPATIBILITY_CORE].sort());
});

test("M4-C12: three unknown fields at random depths never change a valid fixture's verdict (50 seeds each)", () => {
  for (const fixture of fixtures.valid) {
    for (let seed = 1; seed <= 50; seed += 1) {
      const body = ksp.withUnknownFields(fixture.body, ksp.rng(seed));
      assert.notDeepEqual(body, fixture.body);
      const violation = registry.validateBody(fixture.type, fixture.direction, body);
      assert.equal(violation, null, `${fixture.file} seed ${seed}: ${JSON.stringify(violation)}`);
    }
  }
});

test("M4 section 10: the ksp/v1 and pty/v1 envelope schemas accept and reject the same fixtures", () => {
  const hostSchemas = new pty.SchemaRegistry();
  assert.ok(fixtures.envelope.filter((f) => f.valid).length >= 5);
  assert.ok(fixtures.envelope.filter((f) => !f.valid).length >= 10);
  for (const fixture of fixtures.envelope) {
    const kspOk = registry.validateEnvelope(fixture.message) === null;
    const ptyOk = hostSchemas.validate("envelope.schema.json#/$defs/Envelope", fixture.message) === null;
    assert.equal(kspOk, fixture.valid, `ksp ${fixture.file}`);
    assert.equal(ptyOk, fixture.valid, `pty ${fixture.file}`);
  }
});

test("M4 section 4.4: a schema violation carries an RFC 6901 pointer, escaping ~ and /", (t) => {
  const dir = copySchemas(t);
  const file = join(dir, "state.schema.json");
  const schema = JSON.parse(readFileSync(file, "utf8"));
  schema.$defs.AttentionRecord = { type: "object", properties: { "a/b~c": { type: "integer" } } };
  writeFileSync(file, JSON.stringify(schema));
  const local = new ksp.KspRegistry(dir);
  const violation = local.validateBody("attention.list", "response", { records: [{ "a/b~c": "x" }], next_cursor: null });
  assert.deepEqual([violation.pointer, violation.keyword], ["/records/0/a~1b~0c", "type"]);
});
