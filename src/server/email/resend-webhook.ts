import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { DeliveryReceipt, ReceiptType } from "./delivery-events";
import type { ReplayPolicy } from "./replay-policy";
import type { VerifiedWebhook } from "./provider";

/**
 * Resend webhook verification and event mapping (Phase E). Resend signs its webhooks with Svix, which is NOT the fake provider's
 * scheme, so this file is separate from it; everything AFTER verification (correlation, outcome folding, suppression, replay
 * ledger) is the shared, provider-neutral pipeline.
 *
 * What the official documentation says (resend.com/docs/webhooks/verify-webhooks-requests and docs.svix.com/receiving/
 * verifying-payloads/how-manual):
 *   - three headers: `svix-id`, `svix-timestamp` (seconds since epoch), `svix-signature` (space-delimited, versioned base64
 *     signatures, e.g. `v1,<base64>`);
 *   - signed content: `${svix-id}.${svix-timestamp}.${raw body}`, HMAC-SHA256, key = the base64-DECODED part of the signing secret
 *     after the `whsec_` prefix, digest base64-encoded; the signature must be checked against the exact RAW body, compared in
 *     constant time, and the version prefix removed first; the timestamp must be checked against a tolerance (the documentation
 *     leaves the value to the integrator: 300 seconds is the default of Svix's own libraries and is what this adapter uses).
 * Not stated by the pages read: whether a retry carries the same `svix-id` (Resend's inbox-event page says it does, and the id is
 * the idempotency key used here) and whether each retry is re-signed with a fresh timestamp. The latter follows from the
 * documented schedule (retries for about 27 hours) together with a timestamp tolerance of minutes, and is declared in `RESEND_REPLAY`;
 * verify it in a sandbox before activation (docs/email-provider-readiness.md).
 */

export const RESEND_TIMESTAMP_TOLERANCE_SECONDS = 300;

/** Svix retries after 0s, 5s, 5m, 30m, 2h, 5h, 10h and 10h: about 27h35m after the first attempt (docs.svix.com/retries). */
export const RESEND_REPLAY: ReplayPolicy = {
  freshnessSeconds: RESEND_TIMESTAMP_TOLERANCE_SECONDS,
  retryHorizonSeconds: 27 * 3600 + 35 * 60 + 5,
  retriesResigned: true,
};

const SECRET_PREFIX = "whsec_";
const MIN_SECRET_BYTES = 16;

/** The HMAC key of a `whsec_<base64>` signing secret, or null when it is not one (never throws, never echoes the value). */
export function decodeSigningSecret(secret: string): Buffer | null {
  if (!secret.startsWith(SECRET_PREFIX)) return null;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) return null;
  const key = Buffer.from(encoded, "base64");
  return key.length >= MIN_SECRET_BYTES ? key : null;
}

const SVIX_ID = /^[A-Za-z0-9_.-]{1,200}$/;
const SIGNATURE_ENTRY = /^v1,([A-Za-z0-9+/]+={0,2})$/;

export function signResendPayload(key: Buffer, id: string, timestamp: string, rawBody: string) {
  return createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64");
}

type Parsed =
  | { ok: true; id: string; timestamp: string; key: Buffer }
  | { ok: false; reason: "malformed" | "bad_signature" };

/** Header checks, then the signature over the exact raw body. Nothing here looks at the payload yet. */
function verifySignature(
  secret: Buffer | null,
  headers: Record<string, string>,
  rawBody: string,
): Parsed {
  const get = (name: string) => {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name) return value;
    }
    return undefined;
  };
  const id = get("svix-id");
  const timestamp = get("svix-timestamp");
  const signatures = get("svix-signature");
  if (!id || !timestamp || !signatures) return { ok: false, reason: "malformed" };
  if (!SVIX_ID.test(id) || !/^\d{1,12}$/.test(timestamp) || signatures.length > 2048) {
    return { ok: false, reason: "malformed" };
  }
  // No configured secret: nothing can be verified, so nothing is trusted (fail closed, same answer as a wrong signature).
  if (!secret) return { ok: false, reason: "bad_signature" };

  const expected = Buffer.from(signResendPayload(secret, id, timestamp, rawBody), "base64");
  let matched = false;
  for (const entry of signatures.split(" ")) {
    const parsed = SIGNATURE_ENTRY.exec(entry); // other versions are ignored, per the Svix scheme
    if (!parsed) continue;
    const given = Buffer.from(parsed[1], "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) matched = true;
  }
  return matched
    ? { ok: true, id, timestamp, key: secret }
    : { ok: false, reason: "bad_signature" };
}

const envelope = z.object({
  type: z.string().min(1).max(100),
  created_at: z.string().max(64).optional(),
  data: z.record(z.string(), z.unknown()),
});

const emailId = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !new RegExp("[\\s\\u0000-\\u001f\\u007f]").test(value));

/**
 * Resend event -> platform receipt type. An EXPLICIT table: unknown or unsupported types are verified-and-ignored, never
 * guessed. `email.bounced` is a receipt only when Resend says the bounce is Permanent (see `mapBounced`).
 *
 *   email.sent        -> accepted    (Resend accepted the API request: acceptance, not delivery)
 *   email.delivered   -> delivered   (the recipient's mail server accepted it)
 *   email.bounced     -> bounced     (ONLY bounce.type "Permanent"; a temporary bounce is not an event)
 *   email.complained  -> complained
 *   email.failed      -> rejected    (Resend could not send it: invalid recipient, key, domain, quota)
 *   email.suppressed  -> rejected    (Resend refused to send to a suppressed address; code `suppressed`)
 *   email.received    -> an INBOUND notification (a pointer only: the message is fetched by id, see resend-inbound.ts)
 *   everything else (delivery_delayed, opened, clicked, scheduled, domain.*, contact.*, ...) -> ignored
 */
const TYPE_TABLE: Record<string, ReceiptType | "bounce" | undefined> = {
  "email.sent": "accepted",
  "email.delivered": "delivered",
  "email.bounced": "bounce",
  "email.complained": "complained",
  "email.failed": "rejected",
  "email.suppressed": "rejected",
};

/** `MessageRejected` -> `message_rejected`; anything that is not a short plain word becomes no code. */
function machineCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const snake = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return /^[a-z0-9_]{1,64}$/.test(snake) ? snake : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Mapped =
  | { kind: "inbound"; providerRef: string }
  | {
      kind: "receipt";
      type: ReceiptType;
      providerMessageId: string;
      code: string | null;
      sendId: string | null;
      occurredAt: Date;
    }
  | { kind: "ignored" }
  | { kind: "malformed" };

function mapEvent(event: z.infer<typeof envelope>, fallbackAt: Date): Mapped {
  // An inbound message: the notification is only a pointer (Resend: "Webhooks do not include the email body, headers, or
  // attachments"), so NOTHING else in this payload is read, trusted or used for routing. The message is fetched by id.
  if (event.type === "email.received") {
    // Stricter than other event ids: this one becomes a URL path segment, so only what Resend ids are made of is allowed.
    const id = event.data.email_id;
    return typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id)
      ? { kind: "inbound", providerRef: id }
      : { kind: "malformed" };
  }
  const entry = TYPE_TABLE[event.type];
  if (entry === undefined) return { kind: "ignored" };
  const id = emailId.safeParse(event.data.email_id);
  if (!id.success) return { kind: "malformed" };

  let type: ReceiptType;
  let code: string | null = null;
  if (entry === "bounce") {
    const bounce = event.data.bounce;
    const info =
      typeof bounce === "object" && bounce !== null ? (bounce as Record<string, unknown>) : {};
    // Only a PERMANENT bounce is a receipt (it suppresses the address): a temporary or unstated one is never inferred.
    if (info.type !== "Permanent") return { kind: "ignored" };
    type = "bounced";
    code = machineCode(info.subType);
  } else {
    type = entry;
    if (event.type === "email.suppressed") code = "suppressed";
  }

  // Our send id comes back in the tag we attached (`send_id`); when present it must agree with the correlation.
  const tags = event.data.tags;
  const echoed =
    typeof tags === "object" && tags !== null && !Array.isArray(tags)
      ? (tags as Record<string, unknown>).send_id
      : undefined;
  const sendId = typeof echoed === "string" && UUID.test(echoed) ? echoed.toLowerCase() : null;

  const created = event.created_at ? new Date(event.created_at) : null;
  const occurredAt = created && !Number.isNaN(created.getTime()) ? created : fallbackAt;
  return { kind: "receipt", type, providerMessageId: id.data, code, sendId, occurredAt };
}

/**
 * Verifies one Resend webhook request and maps it. Order: headers -> signature over the raw body -> timestamp freshness ->
 * JSON -> event mapping. Nothing before the signature check looks at the payload, and nothing here touches state.
 */
export function verifyResendWebhook(
  secret: Buffer | null,
  input: { headers: Record<string, string>; rawBody: string; now?: Date },
): VerifiedWebhook {
  const verified = verifySignature(secret, input.headers, input.rawBody);
  if (!verified.ok) return verified;

  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - Number(verified.timestamp)) > RESEND_TIMESTAMP_TOLERANCE_SECONDS) {
    return { ok: false, reason: "stale" };
  }

  let json: unknown;
  try {
    json = JSON.parse(input.rawBody);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const parsed = envelope.safeParse(json);
  if (!parsed.success) return { ok: false, reason: "malformed" };

  const replayKey = `resend:${verified.id}`;
  const mapped = mapEvent(parsed.data, new Date(Number(verified.timestamp) * 1000));
  if (mapped.kind === "malformed") return { ok: false, reason: "malformed" };
  if (mapped.kind === "ignored") return { ok: true, kind: "ignored", replayKey };
  if (mapped.kind === "inbound") {
    return { ok: true, kind: "inbound", providerRef: mapped.providerRef, replayKey };
  }

  const event: DeliveryReceipt = {
    eventId: replayKey,
    providerMessageId: mapped.providerMessageId,
    sendId: mapped.sendId,
    type: mapped.type,
    occurredAt: mapped.occurredAt,
    code: mapped.code,
  };
  return { ok: true, kind: "delivery", event, replayKey };
}
