/**
 * READ-ONLY identity check of the sandbox PostgreSQL. Run it only through the wrapper (which loads `.env.sandbox` and runs the preflight):
 *
 *   bash scripts/sandbox-run.sh node scripts/sandbox-db-check.mjs
 *
 * It re-verifies the exact target BEFORE connecting, opens one connection, runs SELECTs inside a READ ONLY transaction and rolls back.
 * It prints the database name, role name, server port, encoding and extension availability: never the URL, a password or a raw error message.
 */
import pg from "pg";

const TARGET = { host: "127.0.0.1", port: "54330", database: "ai_ops_fresh_test" };

let url;
try {
  url = new URL(process.env.DATABASE_URL ?? "");
} catch {
  console.error("db check: DATABASE_URL is not a valid URL");
  process.exit(1);
}
if (
  url.hostname !== TARGET.host ||
  url.port !== TARGET.port ||
  decodeURIComponent(url.pathname.slice(1)) !== TARGET.database ||
  url.search !== ""
) {
  console.error("db check: the target is not exactly the sandbox database; not connecting");
  process.exit(1);
}

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
});

try {
  await client.connect();
} catch (error) {
  // pg messages can name the host or role: print only the SQLSTATE or network code.
  console.error(`db check: connection failed (code: ${error?.code ?? "unknown"})`);
  process.exit(1);
}

try {
  await client.query("BEGIN READ ONLY");
  const identity = (
    await client.query(
      `SELECT current_database() AS database, current_user AS role, inet_server_port() AS port,
              (SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname = current_database()) AS encoding,
              current_setting('server_version') AS server_version,
              (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public') AS public_tables`,
    )
  ).rows[0];
  const vector = (
    await client.query(
      `SELECT a.name, a.default_version, a.installed_version FROM pg_available_extensions a WHERE a.name = 'vector'`,
    )
  ).rows[0];
  await client.query("ROLLBACK");
  console.log(`database: ${identity.database}`);
  console.log(`role: ${identity.role}`);
  console.log(`server port: ${identity.port}`);
  console.log(`encoding: ${identity.encoding}`);
  console.log(`server version: ${identity.server_version}`);
  console.log(`public tables: ${identity.public_tables}`);
  console.log(
    vector
      ? `vector extension: available (version ${vector.default_version}), installed: ${vector.installed_version ?? "no"}`
      : "vector extension: NOT available in this server",
  );
} catch (error) {
  console.error(`db check: query failed (code: ${error?.code ?? "unknown"})`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
