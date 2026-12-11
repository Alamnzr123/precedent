// What the agents learned, scored against the simulator's hidden model (npm run truth).
import { test } from "node:test";
import assert from "node:assert/strict";
import { plantedLift, verdictFor, scorePrecedents, cycle1Offline, plantedEffects } from "../sim/truth.mjs";

test("planted lift is the value's multiplier vs the average of the alternatives", () => {
  assert.ok(Math.abs(plantedLift("DRIFTING", "angle", "empathy") - (1.5 / ((1.1 + 0.85 + 0.9 + 0.6) / 4) - 1)) < 1e-12);
  assert.ok(plantedLift("DRIFTING", "angle", "urgency") < 0);
  assert.equal(plantedLift("DRIFTING", "angle", "nonexistent"), null);
});

test("verdicts", () => {
  assert.equal(verdictFor(0.3), "real");
  assert.equal(verdictFor(0.05), "weak");
  assert.equal(verdictFor(-0.2), "wrong");
});

test("cycle 1 rebuilds exactly as in the recorded run", () => {
  const c1 = cycle1Offline();
  assert.equal(c1.sends, 14767);
  assert.equal((c1.rate * 100).toFixed(2), "6.63");
  assert.equal(c1.candidates.length, 11);
  const p7 = c1.candidates.find((c) => c.id === "P-007");
  assert.deepEqual([p7.segment, p7.lever, p7.value], ["DRIFTING", "channel", "whatsapp"]);
});

test("no cycle-1 precedent points the wrong way, and most strong effects are found", () => {
  const { summary } = scorePrecedents(cycle1Offline().candidates);
  assert.equal(summary.wrong, 0);
  assert.ok(summary.real >= 10, `real ${summary.real}`);
  assert.ok(summary.strongFound >= 8, `strong found ${summary.strongFound}/${summary.strongPlanted}`);
  assert.equal(summary.strongPlanted, plantedEffects().length);
});

test("a first-contact-only refinement matches the planted fatigue penalty", () => {
  const { scored } = scorePrecedents([{ id: "P-012", segment: "DRIFTING", lever: "channel", value: "whatsapp (first contact only)", status: "candidate", lift: 1.08, z: 7.7, n: 2424 }]);
  assert.equal(scored[0].kind, "refinement");
  assert.equal(scored[0].verdict, "real");
});
