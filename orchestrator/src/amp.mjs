// orchestrator/src/amp.mjs — Meko AMP (Postgres clusters inside datapacks).
//
//   npm run amp                                  read-only: vCPU budget + clusters per datapack
//   npm run amp -- create customer-vault 0.25 2Gi [ip]   create a cluster reachable only from your public IP
//   npm run amp -- check                          is your current public IP still allowed on each endpoint?
//   npm run amp -- reopen campaign-ops [ip|cidr]  new endpoint for your current IP (data and password kept)
//
// Free tier: 0.5 vCPU across ALL datapacks. AMP needs 8 GiB memory per vCPU, so 0.25 vCPU pairs with 2Gi.
// Two clusters of 0.25 fit the free cap; one cluster from the portal wizard (0.5 / 4Gi) uses all of it.
import { Meko } from "./meko.mjs";
import { mekoUrl, datapackId } from "./config.mjs";
import { DATAPACKS } from "./contracts.mjs";
import { appendFileSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";

const [cmd, target, cpuArg, memArg] = process.argv.slice(2);
const short = (v) => JSON.stringify(v ?? null, null, 2);

async function client(dp) {
  const m = await new Meko({ name: dp, url: mekoUrl(), apiKey: process.env.MEKO_API_KEY, agentId: "amp-admin", datapackId: datapackId(dp) }).connect();
  await m.useConversation("precedent amp admin");
  return m;
}

if (!process.env.MEKO_API_KEY) { console.log("Set MEKO_API_KEY in .env first."); process.exit(1); }

const arr = (v, ...keys) => (Array.isArray(v) ? v : keys.map((k) => v?.[k]).find(Array.isArray) ?? []);
const idOf = (o, ...keys) => [...keys, "id"].map((k) => o?.[k]).find(Boolean);
const hide = (o) => JSON.parse(JSON.stringify(o ?? null, (k, v) => (/password/i.test(k) ? "(hidden)" : v)));
const publicIp = async () => (await (await fetch("https://api.ipify.org")).text()).trim();

// The read_write endpoint of the "main" branch of precedent-<dp>.
async function writer(m, dp) {
  const key = dp.toUpperCase().replaceAll("-", "_");
  let clusterId = process.env[`MEKO_PG_${key}_CLUSTER_ID`];
  if (!clusterId) {
    const all = arr(await m.call("amp_cluster_list", {}), "clusters", "items");
    const c = all.find((x) => (x.name ?? "").includes(dp)) ?? (all.length === 1 ? all[0] : undefined);
    clusterId = idOf(c, "cluster_id");
  }
  if (!clusterId) throw new Error(`no cluster for ${dp}`);
  const branches = arr(await m.call("amp_branch_list", { cluster_id: clusterId }), "branches", "items");
  const branch = branches.find((b) => b.name === "main") ?? branches[0];
  const branchId = idOf(branch, "branch_id");
  const computes = arr(await m.call("amp_compute_list", { cluster_id: clusterId, branch_id: branchId }), "computes", "items");
  const compute = computes.find((x) => (x.role ?? "read_write") === "read_write") ?? computes[0];
  const computeId = idOf(compute, "compute_id");
  const detail = computeId ? await m.call("amp_compute_get", { cluster_id: clusterId, branch_id: branchId, compute_id: computeId }) : null;
  return { clusterId, branchId, computeId, compute: detail ?? compute, key };
}
const cidrsOf = (c) => JSON.stringify(c ?? {}).match(/\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}/g) ?? [];
const inCidr = (ip, cidr) => {
  const [base, bits] = cidr.split("/");
  const n = (a) => a.split(".").reduce((x, o) => (x << 8) + Number(o), 0) >>> 0;
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (n(ip) & mask) === (n(base) & mask);
};

// npm run amp -- check : is this computer still on the endpoint's allow-list?
if (cmd === "check") {
  const ip = await publicIp();
  console.log(`Your public IP now: ${ip}`);
  let bad = 0;
  for (const dp of DATAPACKS.filter((d) => datapackId(d) && process.env[`MEKO_PG_${d.toUpperCase().replaceAll("-", "_")}_ADDR`])) {
    const m = await client(dp);
    try {
      const w = await writer(m, dp);
      const cidrs = cidrsOf(w.compute);
      const ok = cidrs.some((c) => inCidr(ip, c));
      if (!ok) bad++;
      console.log(`\n${dp}: endpoint ${w.computeId ?? "(none)"} status ${w.compute?.status ?? w.compute?.state ?? "?"}`);
      console.log(`  allowed: ${cidrs.join(", ") || "(not shown)"}  ->  ${ok ? "OK, your IP is allowed" : "YOUR IP IS NOT ALLOWED"}`);
      if (!ok) console.log(`  fix: npm run amp -- reopen ${dp}`);
      if (!cidrs.length) console.log("  raw:", JSON.stringify(hide(w.compute)).slice(0, 600));
    } catch (err) {
      bad++;
      console.log(`\n${dp}: ${err.message} ${JSON.stringify(err.detail ?? "").slice(0, 200)}`);
    }
    await m.close();
  }
  process.exit(bad ? 1 : 0);
}

// npm run amp -- reopen <dp> [ip|cidr] : replace the endpoint with one that allows your current IP.
// The data lives on the branch, not on the endpoint, so it stays. The cloud_admin password stays the
// ORIGINAL one in .env: Meko keeps the root branch's password, so any password returned here is ignored.
if (cmd === "reopen") {
  if (!DATAPACKS.includes(target) || !datapackId(target)) { console.log(`Usage: npm run amp -- reopen <${DATAPACKS.join("|")}> [ip or cidr]`); process.exit(1); }
  const arg = process.argv[4];
  const ip = arg ? arg.split("/")[0] : await publicIp();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) { console.log(`Could not read your public IPv4 (${ip}). Pass it as the last argument.`); process.exit(1); }
  // Default /24: home internet in Indonesia often changes the last part of the IP. Meko allows at most /24.
  const cidr = arg?.includes("/") ? arg : `${ip.split(".").slice(0, 3).join(".")}.0/24`;
  const m = await client(target);
  const w = await writer(m, target);
  const cpu = String(w.compute?.cpu ?? cpuArg ?? "250m");
  const memory = String(w.compute?.memory ?? "2Gi");
  console.log(`${target}: replacing endpoint ${w.computeId} (${cpu} CPU, ${memory}); new allow-list ${cidr}. Data on branch main is kept.`);
  if (w.computeId) {
    await m.call("amp_compute_delete", { cluster_id: w.clusterId, branch_id: w.branchId, compute_id: w.computeId });
    console.log("  old endpoint retired");
  }
  const res = await m.call("amp_compute_create", {
    cluster_id: w.clusterId, branch_id: w.branchId, role: "read_write", cpu, memory,
    connectivity_mode: "ingress_external", allowed_cidrs: [cidr],
  });
  const newId = idOf(res, "compute_id") ?? idOf(res?.compute, "compute_id");
  let addr = "";
  for (let i = 0; i < 30 && !addr; i++) {
    const c = newId ? await m.call("amp_compute_get", { cluster_id: w.clusterId, branch_id: w.branchId, compute_id: newId }) : res;
    const host = c?.host ?? c?.address ?? c?.endpoint ?? c?.external_host ?? "";
    const port = c?.port ?? c?.external_port ?? "";
    addr = host ? (String(host).includes(":") ? String(host) : `${host}:${port || 5432}`) : (JSON.stringify(c).match(/ep-[a-z0-9-]+\.db\.mekodata\.ai:\d+/)?.[0] ?? "");
    if (!addr) await new Promise((r) => setTimeout(r, 10000));
  }
  await m.close();
  if (!addr) { console.log("  new endpoint created, address not ready yet: run npm run amp after a minute and copy the address into .env"); process.exit(1); }
  // Rewrite only the ADDR line; keep a backup of the old .env.
  const env = readFileSync(".env", "utf8");
  copyFileSync(".env", ".env.bak");
  const line = `MEKO_PG_${w.key}_ADDR=${addr}`;
  const re = new RegExp(`^MEKO_PG_${w.key}_ADDR=.*$`, "m");
  writeFileSync(".env", re.test(env) ? env.replace(re, line) : env + `\n${line}\n`);
  console.log(`  new address ${addr} saved to .env (old .env kept as .env.bak). Password unchanged.`);
  console.log("  The endpoint may need a minute to accept connections. Then run your command again.");
  process.exit(0);
}

if (cmd === "create") {
  if (!DATAPACKS.includes(target) || !datapackId(target)) {
    console.log(`Usage: npm run amp -- create <${DATAPACKS.join("|")}> [cpu] [memory] [your-public-ip]`);
    process.exit(1);
  }
  // Meko wants Kubernetes quantities as strings: "250m" = 0.25 vCPU, memory "2Gi" (8 GiB per vCPU).
  const toQty = (v) => (!v ? "250m" : /^\d*\.\d+$/.test(v) ? `${Math.round(Number(v) * 1000)}m` : String(v));
  const cpu = toQty(cpuArg);
  const memory = memArg || "2Gi";
  // Without ingress_external the endpoint is reachable only inside Meko, not from your computer.
  // It is a create-time choice, and Meko refuses a public endpoint without an IP allow-list.
  let ip = process.argv[6];
  if (!ip) ip = (await (await fetch("https://api.ipify.org")).text()).trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) { console.log(`Could not read your public IPv4 (${ip}). Pass it as the last argument.`); process.exit(1); }

  const m = await client(target);
  const budget = await m.call("amp_core_budget", {});
  console.log(`Budget before: ${budget.used_cores}/${budget.max_cores} vCPU used`);
  console.log(`Creating precedent-${target}: ${cpu} CPU, ${memory}, reachable only from ${ip}/32 ...`);
  const res = await m.call("amp_cluster_create", {
    name: `precedent-${target}`,
    with_writer: true,
    cpu,
    memory,
    connectivity_mode: "ingress_external",
    allowed_cidrs: [`${ip}/32`],
  });
  // The generated password is returned ONCE and cannot be recovered: store it in .env, never print it.
  const findKey = (o, re) => {
    if (!o || typeof o !== "object") return undefined;
    for (const [k, v] of Object.entries(o)) {
      if (re.test(k) && typeof v === "string") return v;
      const inner = findKey(v, re);
      if (inner) return inner;
    }
    return undefined;
  };
  const pw = findKey(res, /password/i);
  const clusterId = res?.cluster_id ?? res?.id ?? res?.cluster?.id;
  const key = target.toUpperCase().replaceAll("-", "_");
  const lines = [`\n# Meko AMP cluster for ${target} (created ${new Date().toISOString()}, allowed IP ${ip}/32)`];
  if (clusterId) lines.push(`MEKO_PG_${key}_CLUSTER_ID=${clusterId}`);
  if (pw) lines.push(`MEKO_PG_${key}_PASSWORD=${pw}`);
  appendFileSync(".env", lines.join("\n") + "\n");
  const shown = JSON.parse(JSON.stringify(res, (k, v) => (/password/i.test(k) ? "(saved to .env)" : v)));
  console.log("Created:", short(shown));
  console.log(pw ? "\nPassword saved to .env (it cannot be shown again)." : "\nNo password in the response: see the output above.");
  console.log("Next: wait a minute, then run npm run amp to see the endpoint address.");
  await m.close();
  process.exit(0);
}

// read-only overview
const first = await client(DATAPACKS.find((dp) => datapackId(dp)));
console.log("vCPU budget (all datapacks):", short(await first.call("amp_core_budget", {})));
await first.close();
for (const dp of DATAPACKS) {
  if (!datapackId(dp)) continue;
  const m = await client(dp);
  try {
    const list = await m.call("amp_cluster_list", {});
    const clusters = Array.isArray(list) ? list : (list?.clusters ?? list?.items ?? []);
    console.log(`\n${dp}: ${clusters.length} cluster(s)`);
    for (const c of clusters) {
      console.log(`  ${c.id ?? c.cluster_id}  ${c.name ?? ""}  ${c.status ?? c.state ?? ""}`);
      const branches = await m.call("amp_branch_list", { cluster_id: c.id ?? c.cluster_id });
      for (const b of (Array.isArray(branches) ? branches : (branches?.branches ?? []))) {
        const computes = await m.call("amp_compute_list", { cluster_id: c.id ?? c.cluster_id, branch_id: b.id ?? b.branch_id });
        const list2 = Array.isArray(computes) ? computes : (computes?.computes ?? computes?.items ?? []);
        console.log(`    branch ${b.name ?? b.id}: ${list2.map((x) => `${x.role ?? ""} ${x.cpu ?? ""}vCPU ${x.status ?? ""} ${x.host ?? x.address ?? ""}`).join("; ") || "no compute"}`);
      }
    }
    if (!clusters.length) console.log("  (raw)", JSON.stringify(list).slice(0, 200));
  } catch (err) {
    console.log(`\n${dp}: ${err.message} ${JSON.stringify(err.detail ?? "").slice(0, 200)}`);
  }
  await m.close();
}
