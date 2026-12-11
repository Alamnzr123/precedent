// Context Contracts: which agent may touch which datapack. Checked without calling Meko.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ContextGate, ContextDenied, CONTRACTS } from "../orchestrator/src/contracts.mjs";

test("only the Segmenter can read customer-vault", () => {
  const withVault = Object.entries(CONTRACTS).filter(([, g]) => g["customer-vault"]).map(([a]) => a);
  assert.deepEqual(withVault, ["segmenter"]);
});

test("the Copywriter is refused customer-vault, and the refusal is logged", async () => {
  const denied = [];
  const gate = new ContextGate({ env: {}, onDeny: (d) => denied.push(d) });
  await assert.rejects(gate.check("copywriter", "customer-vault", "read"), ContextDenied);
  assert.equal(denied.length, 1);
  assert.equal(denied[0].reason, "no grant in contract");
});

test("a read-only grant cannot write", async () => {
  const gate = new ContextGate({ env: {} });
  await assert.rejects(gate.check("strategist", "brand-kit", "write"), /read-only grant/);
  assert.equal(await gate.check("analyst", "campaign-ops", "write"), "write");
});
