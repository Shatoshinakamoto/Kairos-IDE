// Negative controls for SC3 and SC13. Each case breaks one rule in a minimal
// valid tree and must produce exactly the expected violation.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPins } from "../check-pins.mjs";

const SHA = "3d3c42e5aac5e3f7a7e1ad0f1c3e9b8f2a4d6c10";
const manifest = {
  packageManager: "pnpm@11.28.9",
  devEngines: { runtime: { name: "node", version: "24.24.0" } },
  dependencies: { react: "19.3.1", "@kairos/domain": "workspace:*" },
};
const LOCK = (...packages) => `version = 4\n${packages.map(([name, version]) => `\n[[package]]\nname = "${name}"\nversion = "${version}"\n`).join("")}`;
const LOCKED = LOCK(["portable-pty", "0.9.0"]);
const workflow = `jobs:\n  lane:\n    runs-on: macos-15\n    steps:\n      - uses: actions/checkout@${SHA}\n`;

function tree(overrides = {}) {
  const files = {
    "package.json": JSON.stringify(manifest),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "rust-toolchain.toml": '[toolchain]\nchannel = "1.99.1"\n',
    "Cargo.lock": LOCKED,
    "Cargo.toml": '[dependencies]\nportable-pty = "=0.9.0"\n',
    ".github/workflows/ci.yml": workflow,
    ...overrides,
  };
  const dir = mkdtempSync(join(tmpdir(), "kairos-pins-"));
  for (const [path, body] of Object.entries(files)) {
    if (body !== null) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), body);
    }
  }
  return dir;
}

function violations(overrides) {
  const dir = tree(overrides);
  try {
    return checkPins(dir).join("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const withDep = (spec) => JSON.stringify({ ...manifest, dependencies: { react: spec } });

test("a compliant tree has no violations", () => {
  assert.equal(violations({}), "");
});

test("this repository has no violations", () => {
  assert.deepEqual(checkPins(fileURLToPath(new URL("../..", import.meta.url))), []);
});

for (const spec of ["^19.3.1", "~19.3.1", "latest", "*", ">=19.0.0", "19.x"]) {
  test(`negative control: dependency spec ${spec} is rejected`, () => {
    assert.match(violations({ "package.json": withDep(spec) }), /expected an exact version/);
  });
}

for (const image of ["ubuntu-latest", "macos-latest", "windows-latest"]) {
  test(`negative control: runner image ${image} is rejected`, () => {
    const body = workflow.replace("macos-15", image);
    assert.match(violations({ ".github/workflows/ci.yml": body }), /floating runner image/);
  });
}

test("negative control: a matrix entry with a floating image is rejected", () => {
  const body = `${workflow}    strategy:\n      matrix:\n        os: [macos-15, ubuntu-latest]\n`;
  assert.match(violations({ ".github/workflows/ci.yml": body }), /floating runner image/);
});

test("negative control: continue-on-error is rejected", () => {
  const body = `${workflow}    continue-on-error: true\n`;
  assert.match(violations({ ".github/workflows/ci.yml": body }), /continue-on-error/);
});

test("negative control: a retry action is rejected", () => {
  const body = `${workflow}      - uses: nick-fields/retry@${SHA}\n`;
  assert.match(violations({ ".github/workflows/ci.yml": body }), /automatic retry/);
});

test("negative control: an action pinned to a tag is rejected", () => {
  const body = workflow.replace(`@${SHA}`, "@v7");
  assert.match(violations({ ".github/workflows/ci.yml": body }), /full commit SHA/);
});

test("negative control: a floating Rust channel is rejected", () => {
  const body = '[toolchain]\nchannel = "stable"\n';
  assert.match(violations({ "rust-toolchain.toml": body }), /exact Rust version/);
});

test("negative control: a loose Cargo requirement is rejected", () => {
  const body = '[dependencies]\nportable-pty = "0.9"\n';
  assert.match(violations({ "Cargo.toml": body }), /expected "=x.y.z"/);
});

const TAURI = "apps/desktop/src-tauri";

test("a desktop crate with exact pins matching its own lockfile is compliant", () => {
  const manifest = '[package]\nname = "kairos-desktop"\n\n[workspace]\n\n[dependencies]\ntauri = "=2.9.0"\nserde = { version = "=1.0.228", features = ["derive"] }\n\n[build-dependencies]\ntauri-build = "=2.5.0"\n\n[dependencies.sha2]\nversion = "=0.10.9"\n';
  const lock = LOCK(["tauri", "2.9.0"], ["serde", "1.0.228"], ["tauri-build", "2.5.0"], ["sha2", "0.10.9"]);
  assert.equal(violations({ [`${TAURI}/Cargo.toml`]: manifest, [`${TAURI}/Cargo.lock`]: lock }), "");
});

test("a missing desktop crate is tolerated until KAI-077 lands", () => {
  assert.equal(violations({}), "");
});

test("negative control: the desktop crate needs its own lockfile", () => {
  assert.match(violations({ [`${TAURI}/Cargo.toml`]: '[workspace]\n\n[dependencies]\n' }), /src-tauri\/Cargo.lock is missing/);
});

test("negative control: loose pins in build, dev, target and table dependencies are rejected", () => {
  const manifest = '[build-dependencies]\ntauri-build = "2"\n\n[dev-dependencies]\ntempfile = "^3"\n\n[target.\'cfg(unix)\'.dependencies]\nlibc = "0.2"\n\n[dependencies.sha2]\nversion = "0.10"\n';
  const lock = LOCK(["tauri-build", "2.5.0"], ["tempfile", "3.1.0"], ["libc", "0.2.1"], ["sha2", "0.10.9"]);
  const found = violations({ [`${TAURI}/Cargo.toml`]: manifest, [`${TAURI}/Cargo.lock`]: lock });
  for (const name of ["tauri-build", "tempfile", "libc", "sha2"]) assert.match(found, new RegExp(`${name} is .*expected "=x.y.z"`));
});

test("negative control: a pin that disagrees with its lockfile is rejected", () => {
  const manifest = '[workspace]\n\n[dependencies]\ntauri = "=2.9.0"\n';
  assert.match(violations({ [`${TAURI}/Cargo.toml`]: manifest, [`${TAURI}/Cargo.lock`]: LOCK(["tauri", "2.9.1"]) }), /pinned "=2.9.0" but .*Cargo.lock locks 2.9.1/);
  assert.match(violations({ "Cargo.lock": LOCK(["portable-pty", "0.9.1"]) }), /portable-pty.*locks 0.9.1/);
});

test("negative control: missing lockfiles are rejected", () => {
  assert.match(violations({ "pnpm-lock.yaml": null }), /pnpm-lock.yaml is missing/);
  assert.match(violations({ "Cargo.lock": null }), /Cargo.lock is missing/);
});

test("negative control: a release-age bypass is rejected", () => {
  const body = "packages: []\nminimumReleaseAgeExclude:\n  - oxlint@1.92.0\n";
  assert.match(violations({ "pnpm-workspace.yaml": body }), /release-age hold/);
});

test("negative control: an unpinned package manager is rejected", () => {
  const body = JSON.stringify({ ...manifest, packageManager: "pnpm@latest" });
  assert.match(violations({ "package.json": body }), /not an exact pnpm version/);
});
