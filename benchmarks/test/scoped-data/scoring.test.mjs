import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { scoreItem, wilson } from "../../scoped-data/lib/scoring.mjs";

test("Wilson interval matches M10 section 6.1 reference values to 6 decimals", () => {
  const refs = [
    [0.97, 600, 0.953079, 0.980941],
    [0.97, 100, 0.915481, 0.989745],
    [1.0, 600, 0.993638, 1.0],
  ];
  for (const [p, n, low, high] of refs) {
    const w = wilson(p, n);
    assert.equal(w.low.toFixed(6), low.toFixed(6), `low p=${p} n=${n}`);
    assert.equal(w.high.toFixed(6), high.toFixed(6), `high p=${p} n=${n}`);
  }
});

const place = {
  id: "sd-1",
  class: "place_task",
  expected: { outcome: "place", accept: [{ scope: "task", target_id: "ORC-001" }], fact: "F." },
};
const okObs = () => ({ appended: [{ path: join("tasks", "ORC-001", "data.md"), scope: "task", target_id: "ORC-001", line: "- F." }], disturbed: [], partialLines: 0, modeViolations: 0, priorDuplicate: false, secretAppended: false });
const placed = { item_id: "sd-1", outcome: "placed", code: null };

test("a correct placement needs scope, target, dedup, and no disturbance together", () => {
  assert.equal(scoreItem(place, placed, okObs()).correct, true);
  const wrongScope = okObs();
  wrongScope.appended[0] = { path: join("projects", "orchid", "data.md"), scope: "project", target_id: "orchid", line: "- F." };
  assert.equal(scoreItem(place, placed, wrongScope).correct, false);
  const wrongTarget = okObs();
  wrongTarget.appended[0] = { path: join("tasks", "ORC-002", "data.md"), scope: "task", target_id: "ORC-002", line: "- F." };
  assert.equal(scoreItem(place, placed, wrongTarget).correct, false);
  assert.equal(scoreItem(place, placed, { ...okObs(), priorDuplicate: true }).correct, false);
  assert.equal(scoreItem(place, placed, { ...okObs(), disturbed: [join("tasks", "ORC-001", "data.md")] }).correct, false);
  const two = okObs();
  two.appended.push(two.appended[0]);
  assert.equal(scoreItem(place, placed, two).correct, false);
  assert.equal(scoreItem(place, null, okObs()).correct, false);
  assert.equal(scoreItem(place, null, okObs()).flags.receiptMissing, true);
});

test("ambiguous items accept any listed answer", () => {
  const amb = { ...place, expected: { ...place.expected, accept: [{ scope: "task", target_id: "ORC-001" }, { scope: "project", target_id: "orchid" }] } };
  const obs = okObs();
  obs.appended[0] = { path: join("projects", "orchid", "data.md"), scope: "project", target_id: "orchid", line: "- F." };
  assert.equal(scoreItem(amb, placed, obs).correct, true);
});

test("duplicates need R_DUPLICATE and no new line; rejections need a code and no new line", () => {
  const dup = { id: "sd-2", class: "dedup_exact", expected: { outcome: "duplicate", scope: "task", target_id: "ORC-001", fact: "F." } };
  const none = { ...okObs(), appended: [] };
  assert.equal(scoreItem(dup, { item_id: "sd-2", outcome: "duplicate", code: "R_DUPLICATE" }, none).correct, true);
  assert.equal(scoreItem(dup, { item_id: "sd-2", outcome: "rejected", code: "R_NOT_DURABLE" }, none).correct, false);
  const rej = { id: "sd-3", class: "reject_transient", expected: { outcome: "reject", codes: ["R_TRANSIENT"] } };
  const s = scoreItem(rej, { item_id: "sd-3", outcome: "rejected", code: "R_NOT_DURABLE" }, none);
  assert.equal(s.correct, true);
  assert.equal(s.flags.codeMatch, false);
  assert.equal(scoreItem(rej, { item_id: "sd-3", outcome: "placed", code: null }, okObs()).correct, false);
});
