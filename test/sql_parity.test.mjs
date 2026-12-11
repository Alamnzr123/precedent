// The SQL views in db/*.sql give the same segments, lift and z as the JS reference (sim/sql_parity.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("SQL views match the JavaScript reference", () => {
  const r = spawnSync(process.execPath, ["--no-warnings", new URL("../sim/sql_parity.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
