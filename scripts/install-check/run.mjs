#!/usr/bin/env node
// KAI-240: runs each install step in its own small Podman container, one after another.
//
// The containers run scripts/install.sh itself, so a pass means the script a user runs works on
// that system. Work is kept between steps in a Podman volume (the home folder) and two images
// (system packages), so a failed run continues with --resume. `clean` deletes all of it.
//
// Usage: node scripts/install-check/run.mjs [--distro <name>]   (the names are in plan.mjs)
//            [--ref <commit>] [--resume] [--from <step>] [--only <step>,...]
//            [--floor-mib 300] [--memory 1600m] [--jobs 1] [--no-heavy] [--keep]
//        node scripts/install-check/run.mjs table|clean [--distro <name>]
// Exit: 0 only when every step of the plan has passed for this commit; 1 otherwise; 2 wrong usage.
//
// It proves Linux on this computer's processor only. A container is not a whole installation:
// graphics, a login screen and a reboot are not tested here.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY, SYSTEMD_UNITS } from "../fork-identity.mjs";
import { defaultCacheDir } from "../ci-guard.mjs";
import { DISTROS, duration, HOME, selectSteps, STEPS, table, UID, unmet, USER } from "./plan.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const ORIGIN = `${IDENTITY.repository}.git`;

export function parseArgs(argv) {
  const options = { command: "run", distro: "ubuntu-24.04", ref: "HEAD", resume: false, from: null, only: [], floorMib: 300, memory: "1600m", jobs: 1, heavy: process.platform === "darwin", keep: false };
  const values = { "--distro": "distro", "--ref": "ref", "--from": "from", "--only": "only", "--floor-mib": "floorMib", "--memory": "memory", "--jobs": "jobs" };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (i === 0 && ["run", "table", "clean"].includes(flag)) options.command = flag;
    else if (flag === "--resume") options.resume = true;
    else if (flag === "--no-heavy") options.heavy = false;
    else if (flag === "--keep") options.keep = true;
    else if (values[flag] && argv[i + 1] !== undefined) options[values[flag]] = argv[++i];
    else throw new Error(`Unknown or incomplete option ${flag}`);
  }
  if (typeof options.only === "string") options.only = options.only.split(",");
  for (const key of ["floorMib", "jobs"]) {
    options[key] = Number(options[key]);
    if (!Number.isInteger(options[key]) || options[key] < 1) throw new Error(`${key} must be a whole number above 0`);
  }
  if (!DISTROS[options.distro]) throw new Error(`Unknown distribution ${options.distro}; use ${Object.keys(DISTROS).join(", ")}`);
  selectSteps(options);
  return options;
}

const names = (distro) => {
  const base = `kairos-install-check-${distro}`;
  return { container: base, volume: base, image: (kind) => `localhost/kairos-install-check:${distro}-${kind}` };
};
const podman = (args, options = {}) => execFileSync("podman", args, { encoding: "utf8", maxBuffer: 2 ** 26, ...options });
const quiet = (args) => spawnSync("podman", args, { encoding: "utf8" });

/** Free bytes where this computer keeps its data. */
export function hostFree() {
  const { bavail, bsize } = statfsSync(process.platform === "darwin" ? "/System/Volumes/Data" : "/");
  return bavail * bsize;
}
const storeUsed = () => Number(podman(["info", "--format", "{{.Store.GraphRootUsed}}"]).trim());

/** On a Mac, hands space freed inside the Podman machine back to the disk. */
function trim() {
  if (process.platform === "darwin") spawnSync("podman", ["machine", "ssh", "sudo fstrim /"], { stdio: "ignore", timeout: 60_000 });
}

function clean(distro) {
  const at = names(distro);
  quiet(["rm", "-f", "-t", "1", at.container]);
  quiet(["volume", "rm", "-f", at.volume]);
  for (const kind of ["app", "deps", "base"]) quiet(["rmi", at.image(kind)]);
  trim();
}

/** Puts the commit into the volume as a one-commit clone, keeping built files when an earlier one is there. */
function placeSource(commit, distro) {
  const at = names(distro);
  const scratch = mkdtempSync(join(tmpdir(), "kairos-install-check-"));
  try {
    const git = (...args) => execFileSync("git", ["-C", scratch, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q", "-b", "main", "kairos");
    const clone = (...args) => git("-C", "kairos", ...args);
    clone("fetch", "-q", "--depth", "1", `file://${REPO}`, commit);
    clone("reset", "-q", "--hard", "FETCH_HEAD");
    clone("remote", "add", "origin", ORIGIN);
    const archive = execFileSync("tar", ["-C", scratch, "-cf", "-", "kairos"], { maxBuffer: 2 ** 30, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const update = quiet(["image", "exists", at.image("deps")]).status === 0;
    // Unpacked inside the volume: a file moved in from the container's own disk keeps that container's
    // SELinux label, and the next container may not read it.
    const script = update
      ? "set -e; umask 0002; rm -rf ~/new-source; mkdir ~/new-source; tar -C ~/new-source -xf - 2>/dev/null; cd ~/kairos; rm -rf .git; mv ~/new-source/kairos/.git .git; rm -rf ~/new-source; git reset -q --hard; git clean -fdq"
      : "set -e; umask 0002; mkdir -p ~/.local/share; cd ~; rm -rf kairos; tar -xf - 2>/dev/null; chmod -R g+w kairos";
    podman(["run", "--rm", "-i", "--user", USER, "--volume", `${at.volume}:${HOME}`, at.image(update ? "deps" : "base"), "bash", "-c", script], { input: archive, encoding: "buffer" });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Runs one command with its output to the log and the screen, under the time cap and the disk floor. */
function supervised(command, args, { log, input, minutes, floorBytes, container }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stopped = null;
    const stop = (why) => { if (stopped) return; stopped = why; quiet(["kill", container]); child.kill("SIGTERM"); };
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { log.write(data); process.stdout.write(data); });
    const disk = setInterval(() => { const free = hostFree(); if (free < floorBytes) stop(`stopped: only ${Math.round(free / 2 ** 20)} MiB free on this computer`); }, 2_000);
    const cap = setTimeout(() => stop(`stopped at its ${minutes} minute cap`), minutes * 60_000);
    child.on("error", (error) => { stopped ??= error.message; });
    child.on("close", (code) => { clearInterval(disk); clearTimeout(cap); resolve({ code: stopped ? 1 : code ?? 1, note: stopped }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// The script arrives on stdin and is read whole first, so no program it starts can swallow the rest of it.
// Ubuntu gives its users umask 0002, so folders they make are group-writable; a container's default is stricter.
const SHELL = ["bash", "-c", 'umask 0002; script=$(cat); exec bash -c "$script" check < /dev/null'];

async function runStep(step, options, log) {
  const at = names(options.distro);
  quiet(["rm", "-f", "-t", "1", at.container]);
  // The guest scripts name the services and the data folder through these, so a new fork name reaches them too.
  const names = ["--env", `KAIROSD_UNIT=${SYSTEMD_UNITS.coordinator}.service`, "--env", `KAIROS_PTY_UNIT=${SYSTEMD_UNITS.host}.service`, "--env", `KAIROS_DATA=${HOME}/.local/share/${IDENTITY.unixFolder}`];
  const env = [...names, "--env", `CARGO_BUILD_JOBS=${options.jobs}`, "--env", "CI=true", ...(step.roomyTemp ? ["--env", "TMPDIR=/roomy"] : [])];
  const common = ["--name", at.container, "--memory", options.memory, "--volume", `${at.volume}:${HOME}`, ...(step.roomyTemp ? ["--tmpfs", "/roomy:rw,exec,mode=1777,size=3g"] : []), ...env];
  let args;
  if (step.init) {
    podman(["run", "--detach", "--systemd=always", "--user", "root", ...common, at.image(step.image), "/sbin/init"]);
    const uid = UID;
    const session = ["--user", USER, "--workdir", HOME, "--env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "--env", `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`, "--env", `HOME=${HOME}`, ...env];
    const until = Date.now() + 30_000;
    while (quiet(["exec", ...session, at.container, "systemctl", "--user", "show-environment"]).status !== 0) {
      if (Date.now() > until) return { code: 1, note: "the container's systemd user session did not start" };
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    args = ["exec", "-i", ...session, at.container, ...SHELL];
  } else {
    args = ["run", "-i", "--user", USER, "--workdir", HOME, ...common, at.image(step.image), ...SHELL];
  }
  const heavy = step.heavy && options.heavy;
  const [command, full] = heavy
    ? [process.execPath, [join(REPO, "scripts", "heavy.mjs"), "--label", `install-check ${options.distro} ${step.name}`, "--", "podman", ...args]]
    : ["podman", args];
  // Waiting for the heavy lock must not eat the step's own time.
  const result = await supervised(command, full, { log, input: step.script, minutes: step.minutes + (heavy ? 120 : 0), floorBytes: options.floorMib * 2 ** 20, container: at.container });
  if (result.code === 0 && step.commit) podman(["commit", "-q", "--change", "USER root", at.container, at.image(step.commit)]);
  quiet(["rm", "-f", "-t", "1", at.container]);
  return result;
}

async function main(argv) {
  let options;
  try { options = parseArgs(argv); } catch (error) { console.error(`install-check: ${error.message}`); return 2; }
  const at = names(options.distro);
  const folder = join(defaultCacheDir(), "install-check", options.distro);
  const stateFile = join(folder, "state.json");
  mkdirSync(folder, { recursive: true });
  const saved = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { results: {} };
  if (options.command === "table") { console.log(table(saved.results)); return 0; }
  if (options.command === "clean") { clean(options.distro); rmSync(stateFile, { force: true }); console.log("Removed this check's containers, volume and images."); return 0; }

  const commit = execFileSync("git", ["-C", REPO, "rev-parse", `${options.ref}^{commit}`], { encoding: "utf8" }).trim();
  const continuing = options.resume || options.from !== null || options.only.length > 0;
  if (!continuing) { clean(options.distro); saved.results = {}; }
  const results = saved.results;
  const save = () => writeFileSync(stateFile, `${JSON.stringify({ distro: options.distro, results }, null, 2)}\n`);
  console.log(`install-check: ${options.distro} (${podman(["info", "--format", "{{.Host.Arch}}"]).trim()}) at ${commit}, logs in ${folder}`);
  if (quiet(["image", "exists", at.image("base")]).status !== 0) podman(["build", "-q", "-t", at.image("base"), "-"], { input: DISTROS[options.distro].containerfile });
  placeSource(commit, options.distro);

  for (const step of selectSteps(options)) {
    // --resume keeps a pass only for the same commit. --from and --only run what they name.
    if (options.resume && !options.from && results[step.name]?.status === "passed" && results[step.name].commit === commit) { results[step.name].note = "passed in an earlier run"; continue; }
    const missing = unmet(step, results);
    if (missing.length) { results[step.name] = { status: "blocked", note: `needs ${missing.join(", ")}`, commit }; save(); continue; }
    if (hostFree() < options.floorMib * 2 ** 20) { results[step.name] = { status: "blocked", note: `under ${options.floorMib} MiB free on this computer`, commit }; save(); continue; }
    console.log(`\n=== ${step.name}: ${step.proves}`);
    const log = createWriteStream(join(folder, `${step.name}.log`));
    const before = storeUsed(), began = Date.now();
    let result;
    try { result = await runStep(step, options, log); } catch (error) { result = { code: 1, note: error.message.split("\n")[0] }; }
    await new Promise((resolve) => log.end(resolve));
    results[step.name] = { status: result.code === 0 ? "passed" : "failed", ms: Date.now() - began, diskBytes: storeUsed() - before, note: result.note ?? (result.code === 0 ? null : `exit ${result.code}`), commit };
    save();
    console.log(`=== ${step.name}: ${results[step.name].status} in ${duration(results[step.name].ms)}, ${Math.round(hostFree() / 2 ** 20)} MiB free here`);
  }
  console.log(`\n${options.distro}, Linux ${podman(["info", "--format", "{{.Host.Arch}}"]).trim()} only, in containers:\n\n${table(results)}`);
  const passed = STEPS.every((step) => results[step.name]?.status === "passed" && results[step.name].commit === commit);
  if (passed && !options.keep) clean(options.distro);
  else console.log(passed ? "" : "\nNot every step has passed for this commit. Continue with --resume, or delete the leftovers with `clean`.");
  return passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
