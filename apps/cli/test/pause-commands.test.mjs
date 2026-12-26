// KAI-220: `kairos session pause-all` and `kairos session resume-paused` over the real authenticated
// protocol against a real kairosd: a pause (with and without a hold) and a resume answer, a retry
// prints the same summary, and usage errors never send a request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { endCauseLine } from "../dist/cli.js";
import { startReady, tempSupport } from "../../../services/kairosd/test/helpers.mjs";

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

test("kairos session pause-all pauses, holds, and resume-paused resumes", { timeout: 90_000 }, async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const ok = async (args) => {
    const result = await command(support, args);
    assert.equal(result.code, EXIT.ok, `${args.join(" ")}: ${result.err}`);
    return result;
  };

  const paused = await ok(["session", "pause-all"]);
  assert.match(paused.out, /^ {2}paused {6}0 agents \(0 ended at the deadline, 0 had already ended\)$/m);
  assert.match(paused.out, /^ {2}resumes {5}kairos session resume-paused$/m);
  // KWB-18: a restart resumes nothing unless the user switched that on, so the answer must not promise it.
  assert.match(paused.out, /^ +\(also when Kairos next starts, if sessions\.resume_after_restart is on\)$/m);

  const held = await ok(["session", "pause-all", "--hold-minutes", "90", "--deadline-ms", "2000", "--json"]);
  assert.deepEqual(held.json().response.body, { suspended: 0, forced: 0, already_ended: 0 });
  const replay = await command(support, ["retry", held.json().command_id]);
  assert.equal(replay.code, EXIT.ok, replay.err);
  assert.match(replay.out, /^ {2}paused {6}0 agents /m);
  assert.match(replay.out, /^ {2}resumes {5}in 90 min, or: kairos session resume-paused$/m);
  assert.match(replay.out, new RegExp(`^ {2}command_id {2}${held.json().command_id}$`, "m"), "the same command, asked again");
  assert.match((await ok(["session", "pause-all", "--hold-minutes", "5"])).out, /^ {2}resumes {5}in 5 min, or: kairos session resume-paused$/m);

  const resumed = await ok(["session", "resume-paused"]);
  assert.match(resumed.out, /^ {2}resuming {4}0 paused agents, 2 s apart$/m);
  const again = (await ok(["session", "resume-paused", "--json"])).json();
  assert.deepEqual(again.response.body, { paused: 0 });
  assert.match((await ok(["retry", again.command_id])).out, /^ {2}resuming {4}0 paused agents/m);

  // One agent: an unknown session is refused, and the end cause reads as a pause.
  const unknown = await command(support, ["session", "pause", "01a27bae-20f1-7552-aee5-3807659f0150"]);
  assert.equal(unknown.code, EXIT.refused, "refused before anything ran");
  assert.match(unknown.out + unknown.err, /E_NOT_FOUND/);
  assert.equal(endCauseLine({ reason: "paused", by: "user", paused_at: "2026-12-15T22:00:00.000Z" }), "\n    paused: by you, until you resume it, since 2026-12-15T22:00:00.000Z");
  assert.match(endCauseLine({ reason: "paused", by: "kairos", paused_at: "x" }), /by Kairos, until it is resumed/);

  for (const bad of [["session", "pause"], ["session", "pause", "a", "b"], ["session", "pause", "a", "--deadline-ms", "999"], ["session", "pause-all", "--hold-minutes", "0"], ["session", "pause-all", "--hold-minutes", "1441"], ["session", "pause-all", "--deadline-ms", "999"], ["session", "pause-all", "extra"], ["session", "resume-paused", "extra"]]) {
    const result = await command(support, bad);
    assert.equal(result.code, EXIT.usage, `${bad.join(" ")} is a usage error`);
    assert.equal(result.out, "");
  }
});
