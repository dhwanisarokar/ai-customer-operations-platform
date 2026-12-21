/**
 * Fails CLOSED unless the environment of THIS process is exactly the local Resend-inbound sandbox: one disposable PostgreSQL database
 * and one Redis logical database on loopback, nothing else. Run it through `scripts/sandbox-run.sh` (which clears the inherited
 * environment and loads `.env.sandbox` first); never run a sandbox command without it.
 *
 * Static checks only: it opens no connection, reads no file and contacts nothing. It prints the NAME of the rule that failed and
 * never a value (no URL, no host, no password).
 *
 *   node scripts/sandbox-preflight.mjs        exit 0 = every rule holds, 1 = a rule failed
 */
const EXPECTED = {
  database: {
    protocol: "postgresql:",
    host: "127.0.0.1",
    port: "54330",
    name: "ai_ops_fresh_test",
  },
  redis: { protocol: "redis:", host: "127.0.0.1", port: "6391", db: "3" },
  dotenvFile: ".env.sandbox",
};

const env = process.env;
const failures = [];
const fail = (rule) => failures.push(rule);

function parse(name) {
  const raw = env[name];
  if (raw === undefined || raw === "") return null;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

function checkDatabase(name) {
  const url = parse(name);
  if (url === null) return fail(`${name} is not set`);
  if (url === undefined) return fail(`${name} is not a valid URL`);
  const want = EXPECTED.database;
  if (url.protocol !== want.protocol) fail(`${name}: protocol is not ${want.protocol}`);
  if (url.hostname !== want.host) fail(`${name}: host is not exactly ${want.host}`);
  if (url.port !== want.port) fail(`${name}: port is not exactly ${want.port}`);
  if (decodeURIComponent(url.pathname.slice(1)) !== want.name) {
    fail(`${name}: database name is not exactly ${want.name}`);
  }
  // A query string can override the host, port or database (libpq style), so none is accepted.
  if (url.search !== "" || url.hash !== "") fail(`${name}: must not carry query parameters`);
}

// 1. Which file was loaded: only the sandbox file, selected explicitly.
for (const name of ["DOTENV_CONFIG_PATH", "DOTENV_PATH"]) {
  if (env[name] !== EXPECTED.dotenvFile) fail(`${name} is not exactly ${EXPECTED.dotenvFile}`);
}
if (env.DOTENV_KEY !== undefined) fail("DOTENV_KEY must not be set");

// 2. The database: both variables, identical, exact host, port and name.
checkDatabase("DATABASE_URL");
checkDatabase("TEST_DATABASE_URL");
if (env.DATABASE_URL !== env.TEST_DATABASE_URL) fail("DATABASE_URL and TEST_DATABASE_URL differ");
for (const name of ["PGHOST", "PGPORT", "PGDATABASE", "PGSERVICE", "PGSERVICEFILE", "PGHOSTADDR"]) {
  if (env[name] !== undefined) fail(`${name} must not be set`);
}

// 3. Redis: application URL exact; the test URL (database 15, flushed by the BullMQ suites) must stay unset.
{
  const url = parse("REDIS_URL");
  if (url === null) fail("REDIS_URL is not set");
  else if (url === undefined) fail("REDIS_URL is not a valid URL");
  else {
    const want = EXPECTED.redis;
    if (url.protocol !== want.protocol) fail(`REDIS_URL: protocol is not ${want.protocol}`);
    if (url.hostname !== want.host) fail(`REDIS_URL: host is not exactly ${want.host}`);
    if (url.port !== want.port) fail(`REDIS_URL: port is not exactly ${want.port}`);
    if (url.pathname !== `/${want.db}`)
      fail(`REDIS_URL: logical database is not exactly ${want.db}`);
    if (url.search !== "" || url.hash !== "") fail("REDIS_URL: must not carry query parameters");
  }
}
if (env.TEST_REDIS_URL !== undefined)
  fail("TEST_REDIS_URL must stay unset (the BullMQ suites flush it)");

// 4. Email: off by default. `SANDBOX_MODE=resend` (set only by `sandbox-run.sh --resend`) allows exactly the four Resend variables,
//    each with a real-looking, non-placeholder value, and requires the inert Clerk stand-ins, no Gemini key and no telemetry.
const RESEND_MODE = env.SANDBOX_MODE === "resend";
if (env.SANDBOX_MODE !== undefined && !RESEND_MODE) fail("SANDBOX_MODE is not a known mode");
const ALLOWED_EMAIL = new Set([
  "EMAIL_PROVIDER",
  "EMAIL_PLATFORM_DOMAIN",
  "EMAIL_PROVIDER_API_KEY",
  "EMAIL_WEBHOOK_SECRET",
]);
for (const name of Object.keys(env)) {
  if (/^RESEND_/.test(name)) fail(`${name} must not be set`);
  else if (/^EMAIL_/.test(name) && !(RESEND_MODE && ALLOWED_EMAIL.has(name)))
    fail(`${name} must not be set`);
}
if (RESEND_MODE) {
  const filled = (name) =>
    env[name] !== undefined && env[name] !== "" && !/replace_me|placeholder/i.test(env[name]);
  if (env.EMAIL_PROVIDER !== "resend") fail("EMAIL_PROVIDER is not exactly resend");
  if (
    !filled("EMAIL_PLATFORM_DOMAIN") ||
    !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.resend\.app$/.test(env.EMAIL_PLATFORM_DOMAIN)
  ) {
    fail("EMAIL_PLATFORM_DOMAIN is not a filled-in <id>.resend.app host");
  }
  if (!filled("EMAIL_PROVIDER_API_KEY") || !env.EMAIL_PROVIDER_API_KEY.startsWith("re_")) {
    fail("EMAIL_PROVIDER_API_KEY is not filled in (re_...)");
  }
  if (!filled("EMAIL_WEBHOOK_SECRET") || !env.EMAIL_WEBHOOK_SECRET.startsWith("whsec_")) {
    fail("EMAIL_WEBHOOK_SECRET is not filled in (whsec_...)");
  }
  if (env.NODE_ENV !== "development") fail("NODE_ENV is not exactly development");
  if (env.NEXT_TELEMETRY_DISABLED !== "1") fail("NEXT_TELEMETRY_DISABLED is not 1");
  if ((env.GEMINI_API_KEY ?? "") !== "") fail("GEMINI_API_KEY must be empty");
  if (env.CLERK_SECRET_KEY !== "sk_test_sandboxdummy")
    fail("CLERK_SECRET_KEY is not the inert stand-in");
  if (env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY !== "pk_test_c2FuZGJveC5pbnZhbGlkJA==") {
    fail("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is not the inert stand-in");
  }
  for (const name of Object.keys(env)) {
    if (/^NEXT_PUBLIC_CLERK_.*_URL$/.test(name) && env[name] !== "") fail(`${name} must be empty`);
  }
  for (const name of ["SANDBOX_APP_PORT", "SANDBOX_FORWARDER_PORT"]) {
    if (!/^[1-9][0-9]{3,4}$/.test(env[name] ?? "") || Number(env[name]) > 65535)
      fail(`${name} is not a valid port`);
  }
  if (env.SANDBOX_APP_PORT === env.SANDBOX_FORWARDER_PORT)
    fail("the app and forwarder ports are the same");
}

// 5. Never a production process, and no other URL-like variable may point away from this machine.
if (env.NODE_ENV === "production") fail("NODE_ENV is production");
const KNOWN = new Set(["DATABASE_URL", "TEST_DATABASE_URL", "REDIS_URL"]);
for (const [name, value] of Object.entries(env)) {
  if (KNOWN.has(name) || !/_(URL|URI)$/i.test(name) || !value) continue;
  let host = null;
  try {
    host = new URL(value).hostname;
  } catch {
    // not parseable as a URL: it names no host
  }
  if (host !== null && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
    fail(`${name}: points at a non-loopback host`);
  }
}

if (failures.length > 0) {
  console.error("sandbox preflight: FAILED");
  for (const rule of failures) console.error(`  - ${rule}`);
  process.exit(1);
}
console.log("sandbox preflight: ok (static checks only; no connection was made)");
