import { Pool } from "pg";
import { fetchReviewRecord } from "./resend-review";
import { decodeSigningSecret, verifyResendWebhook } from "./resend-webhook";
import { MAX_WEBHOOK_BODY_BYTES, readBodyWithLimit } from "./webhook-body";

// Supplied by scripts/build-email-receiver.mjs for the isolated Vercel function.
declare const SUPABASE_DATABASE_CA: string;

type Result = "quarantined" | "duplicate" | "ignored" | "full" | "held";
type Enqueue = (key: string, ref: string) => Promise<Result>;
let pool: Pool | undefined;

async function enqueue(key: string, ref: string): Promise<Result> {
  if (!pool) {
    const url = new URL(process.env.INBOUND_DATABASE_URL ?? "");
    if (
      !["postgresql:", "postgres:"].includes(url.protocol) ||
      !url.hostname.endsWith(".pooler.supabase.com") ||
      !/^email_receiver\.[a-z0-9]+$/.test(url.username) ||
      url.port !== "6543" ||
      url.pathname !== "/postgres" ||
      !url.password ||
      url.search ||
      url.hash
    )
      throw new Error("Invalid receiver connection");
    pool = new Pool({
      connectionString: url.href,
      ssl: { ca: SUPABASE_DATABASE_CA, rejectUnauthorized: true },
      max: 1,
      connectionTimeoutMillis: 6000,
      idleTimeoutMillis: 5000,
      query_timeout: 10000,
    });
    pool.on("error", () => console.error("Receiver database connection closed"));
  }
  const result = await pool.query("select inbound_private.enqueue($1, $2) as status", [key, ref]);
  const status = result.rows[0]?.status;
  if (status !== "quarantined" || !process.env.EMAIL_PROVIDER_API_KEY) return status;
  const record = await fetchReviewRecord(ref, process.env.EMAIL_PROVIDER_API_KEY);
  const saved = await pool.query("select inbound_private.review($1,$2,$3::jsonb) as status", [
    key,
    ref,
    JSON.stringify(record),
  ]);
  return saved.rows[0]?.status;
}

/** Queue before fetching. A transient failure returns 503 so a signed retry can resume. */
export async function receive(request: Request, save: Enqueue = enqueue): Promise<Response> {
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const unavailable = () => Response.json({ status: "unavailable" }, { status: 503 });
  try {
    const secret = decodeSigningSecret(process.env.EMAIL_WEBHOOK_SECRET ?? "");
    if (!secret) return unavailable();
    const rawBody = await readBodyWithLimit(request, MAX_WEBHOOK_BODY_BYTES);
    if (rawBody === null) return new Response(null, { status: 413 });
    const verified = verifyResendWebhook(secret, {
      rawBody,
      headers: Object.fromEntries(request.headers.entries()),
    });
    if (!verified.ok)
      return new Response(null, { status: verified.reason === "malformed" ? 400 : 401 });
    if (verified.kind !== "inbound") return Response.json({ status: "ignored" });
    const status = await save(verified.replayKey, verified.providerRef);
    if (
      status === "quarantined" ||
      status === "duplicate" ||
      status === "ignored" ||
      status === "held"
    ) {
      return Response.json({ status });
    }
    return unavailable();
  } catch {
    return unavailable();
  }
}

const receiver = { fetch: (request: Request) => receive(request) };
export default receiver;
