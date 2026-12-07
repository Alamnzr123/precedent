// orchestrator/src/pg.mjs — connections to the Meko AMP Postgres clusters (one per datapack).
// .env: MEKO_PG_<DATAPACK>_ADDR (host:port from `npm run amp`) and MEKO_PG_<DATAPACK>_PASSWORD (written by `npm run amp -- create`).
// Optional: MEKO_PG_USER (default cloud_admin), MEKO_PG_DATABASE (default postgres), MEKO_PG_SSL=no-verify.
import pg from "pg";

export function connConfig(dp, env = process.env) {
  const key = dp.toUpperCase().replaceAll("-", "_");
  const addr = env[`MEKO_PG_${key}_ADDR`];
  const password = env[`MEKO_PG_${key}_PASSWORD`];
  if (!addr) throw new Error(`MEKO_PG_${key}_ADDR is empty. Copy the address shown by "npm run amp" (host:port).`);
  if (!password) throw new Error(`MEKO_PG_${key}_PASSWORD is empty. It was written to .env by "npm run amp -- create".`);
  const [host, port] = addr.split(":");
  return {
    host, port: Number(port || 5432), password,
    user: env.MEKO_PG_USER || "cloud_admin",
    database: env.MEKO_PG_DATABASE || "postgres",
    ssl: { rejectUnauthorized: env.MEKO_PG_SSL !== "no-verify" },
    connectionTimeoutMillis: 20000,
  };
}

export async function pgConnect(dp) {
  const cfg = connConfig(dp);
  const client = new pg.Client(cfg);
  try {
    await client.connect();
  } catch (err) {
    const m = err.message || String(err);
    let hint = "";
    if (/timeout|ETIMEDOUT|ECONNREFUSED|terminated unexpectedly|ECONNRESET/i.test(m)) hint = `Your public IP has probably changed (the endpoint only accepts its allow-list). Run: npm run amp -- check   then   npm run amp -- reopen ${dp}`;
    else if (/password authentication failed/i.test(m)) hint = "Wrong user or password. Try MEKO_PG_USER in .env if the user is not cloud_admin.";
    else if (/does not exist/i.test(m)) hint = "Set MEKO_PG_DATABASE in .env to the database name shown in the Meko portal.";
    else if (/self.signed|certificate/i.test(m)) hint = "Certificate check failed. As a temporary workaround set MEKO_PG_SSL=no-verify in .env.";
    else if (/SSL|ssl/.test(m)) hint = "SSL handshake problem. Try MEKO_PG_SSL=no-verify in .env.";
    throw new Error(`${dp}: cannot connect to ${cfg.host}:${cfg.port} as ${cfg.user}: ${m}${hint ? `\n      ${hint}` : ""}`);
  }
  return client;
}
