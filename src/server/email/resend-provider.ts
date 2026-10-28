import { metrics } from "@/server/observability/metrics";
import { assertSafeHeaderValue } from "./address";
import type { Secret } from "./secret";
import { Secret as SecretValue } from "./secret";
import { normalizeReceivedEmail } from "./resend-inbound";
import { decodeSigningSecret, RESEND_REPLAY, verifyResendWebhook } from "./resend-webhook";
import type {
  AddressCheck,
  EmailProvider,
  InboundFetchResult,
  OutboundEmail,
  ProviderReadiness,
  SendResult,
  SendingCapabilities,
  VerifiedWebhook,
} from "./provider";

/**
 * The Resend adapter (Phase E). It talks to Resend only through an injected `fetch`, so every test runs offline against a mock;
 * nothing in the application constructs it with a network-capable `fetch` unless `EMAIL_PROVIDER=resend` is configured, and in
 * production the capability policy refuses it for sending until its readiness is `verified` with evidence
 * (docs/email-provider-readiness.md). It is NOT activated by this phase.
 *
 * What is used, and where it comes from (resend.com/docs/api-reference/emails/send-email, .../errors, .../dashboard/emails/
 * idempotency-keys): `POST https://api.resend.com/emails`, `Authorization: Bearer <key>`, JSON body `from` ("Name <addr>"), `to`
 * (array), `subject`, `text`, `headers`, `tags`; `Idempotency-Key` header (1-256 characters, kept 24 hours; the same key and
 * payload returns the original response and sends nothing again; a different payload is 409 `invalid_idempotent_request`; a
 * request still in flight is 409 `concurrent_idempotent_requests`); success is `{ "id": "<uuid>" }`.
 *
 * What is NOT claimed: exactly-once delivery (the guarantee is Resend's documented 24-hour idempotency, and the platform keeps
 * its whole retry horizon inside it); a lookup by key (none is documented, so none is declared); that Resend preserves our
 * `Message-ID`, `In-Reply-To` and `References` headers (documented only as "custom headers": a sandbox check is part of
 * activation). Inbound mail (Phase F) is fetched through the documented receiving API and normalized in `resend-inbound.ts`; every
 * message is HELD for review because Resend documents authentication verdicts but not the domains they passed for.
 */

export const RESEND_API_URL = "https://api.resend.com/emails";
/** `GET {this}/{id}?html_format=cid`: the documented "retrieve received email" endpoint. */
export const RESEND_RECEIVING_URL = "https://api.resend.com/emails/receiving";
/** The fetch of an inbound message is bounded tighter than a send: nothing is waiting on it, and a retry is free. */
export const RESEND_FETCH_TIMEOUT_MS = 15_000;
/** A received-email response larger than this is refused (inline images are requested as `cid:` references, not base64). */
export const MAX_RECEIVED_RESPONSE_BYTES = 5 * 1024 * 1024;
const RECEIVED_ID = /^[A-Za-z0-9_-]{1,256}$/;
/** Shorter than the worker's own 45 s bound, so the adapter classifies a timeout itself instead of the worker doing it. */
export const RESEND_REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;

export type ResendFetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Declared, not verified. Idempotency (24 hours) is documented; keeping it covers the platform's retry horizon (about an hour,
 * see `requiredKeyRetentionMs`). There is no documented lookup of a send by idempotency key, so none is declared and the
 * late-acceptance bound stays unknown: an ambiguous send is resolved ONLY by retrying with the same key, and if the budget runs
 * out it stays UNKNOWN (never a failure, never a blind resend).
 */
export const RESEND_SENDING: SendingCapabilities = {
  idempotentByKey: true,
  keyRetentionMs: 24 * 3600_000,
  lookupByKey: false,
  lookupConsistency: "none",
  lookupSettleMs: null,
  lookupRetentionMs: null,
  lateAcceptanceCeilingMs: null,
};

export const RESEND_READINESS: ProviderReadiness = { status: "declared", evidence: null };
/**
 * Inbound is a SEPARATE claim from sending (Phase H). Nothing about receiving was observed against the real Resend: the contract in
 * `resend-inbound.ts` comes from documentation only. It becomes `verified` only with the recorded sandbox evidence
 * (docs/email-inbound-sandbox-verification.md), never because tests pass.
 */
export const RESEND_INBOUND_READINESS: ProviderReadiness = { status: "declared", evidence: null };

const PROVIDER_ID = /^[A-Za-z0-9_-]{1,256}$/;
const TAG_VALUE = /^[A-Za-z0-9_-]{1,256}$/;

/** `"Name" <addr>`: the name is always quoted, so no character in it can change the meaning of the header. */
function formatFrom(address: string, name: string): string {
  const quoted = name.replace(/["\\]/g, "\\$&");
  return `"${quoted}" <${address}>`;
}

/** Coarse, low-cardinality class of a failed fetch (never provider text): what an operator needs to tell a key problem from an outage. */
function fetchFailureKind(status: number): string {
  if (status === 401 || status === 403) return "credential";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  if (status >= 300 && status < 400) return "redirect";
  return "other";
}

async function readBounded(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Resend's error `name` (`rate_limit_exceeded`, `invalid_idempotent_request`...), when the body is JSON that has one. */
function errorName(text: string | null): string | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "name" in parsed) {
      const name = (parsed as { name: unknown }).name;
      return typeof name === "string" && /^[a-z0-9_]{1,64}$/.test(name) ? name : null;
    }
  } catch {
    /* not JSON */
  }
  return null;
}

/**
 * Status (and Resend's documented error name) -> the platform's four result classes. Every row below is from the documented
 * error table; anything else is `unexpected_status` and permanent, because retrying something nobody understands only
 * repeats it. Codes are short machine codes, never provider text.
 */
export function classifyHttpFailure(
  status: number,
  name: string | null,
): Extract<SendResult, { ok: false }> {
  if (status === 429) {
    return {
      ok: false,
      retryable: true,
      code: name === "rate_limit_exceeded" || name === null ? "rate_limited" : "quota_exceeded",
    };
  }
  if (status === 409) {
    // Another request with our key is still running: documented as safe to retry later.
    if (name === "concurrent_idempotent_requests") {
      return { ok: false, retryable: true, code: "concurrent_request" };
    }
    if (name === "resource_locked") return { ok: false, retryable: true, code: "resource_locked" };
    // The key was already used with a DIFFERENT payload: an earlier request with it may have been accepted. Neither "sent" nor
    // "not sent" can be said, so it is ambiguous (retried with the same key within the budget, then UNKNOWN for an operator).
    return { ok: false, ambiguous: true, code: "idempotency_conflict" };
  }
  if (status === 401) return { ok: false, retryable: false, code: "auth_failed" };
  if (status === 403) return { ok: false, retryable: false, code: "provider_forbidden" };
  if (status === 400 || status === 422)
    return { ok: false, retryable: false, code: "invalid_request" };
  if (status === 404 || status === 405)
    return { ok: false, retryable: false, code: "provider_endpoint_error" };
  if (status >= 500 && status <= 599) return { ok: false, retryable: true, code: "provider_error" };
  return { ok: false, retryable: false, code: "unexpected_status" };
}

export type ResendOptions = {
  apiKey: Secret;
  /** Web process only: verifies webhooks. Absent (the worker): every webhook is refused, fail closed. */
  webhookSecret?: Secret | null;
  fetch?: ResendFetch;
  requestTimeoutMs?: number;
  /** The platform domain (`EMAIL_PLATFORM_DOMAIN`): the only domain `ensureAddress` accepts. */
  platformDomain?: string | null;
};

export class ResendEmailProvider implements EmailProvider {
  readonly name = "resend";
  readonly replay = RESEND_REPLAY;
  readonly sending: SendingCapabilities = RESEND_SENDING;
  readonly readiness: ProviderReadiness = RESEND_READINESS;
  readonly inboundReadiness: ProviderReadiness = RESEND_INBOUND_READINESS;

  readonly #apiKey: Secret;
  readonly #webhookKey: Buffer | null;
  readonly #fetch: ResendFetch;
  readonly #timeoutMs: number;
  readonly #platformDomain: string | null;

  constructor(options: ResendOptions) {
    this.#apiKey = options.apiKey;
    this.#webhookKey = options.webhookSecret
      ? decodeSigningSecret(options.webhookSecret.reveal())
      : null;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.requestTimeoutMs ?? RESEND_REQUEST_TIMEOUT_MS;
    this.#platformDomain = options.platformDomain?.toLowerCase() ?? null;
  }

  /**
   * Resend receives mail for EVERY address at a domain that has its MX record (resend.com/docs/dashboard/receiving/introduction),
   * and no per-address provisioning call is documented, so there is nothing to ask the API. This only checks that the address is on
   * the platform domain; it does NOT prove the MX record or the domain's verification, which are activation checks (see
   * docs/email-provider-readiness.md). Never contacts Resend.
   */
  async ensureAddress(address: string): Promise<AddressCheck> {
    if (!this.#platformDomain) return { ok: false, code: "platform_domain_unknown" };
    return address.toLowerCase().endsWith(`@${this.#platformDomain}`)
      ? { ok: true }
      : { ok: false, code: "address_not_on_platform_domain" };
  }

  verifyWebhook(input: {
    headers: Record<string, string>;
    rawBody: string;
    now?: Date;
  }): VerifiedWebhook {
    return verifyResendWebhook(this.#webhookKey, input);
  }

  /**
   * Fetches a received message by the id the VERIFIED webhook named (`GET /emails/receiving/{id}?html_format=cid`, Bearer key,
   * never a URL taken from a payload) and normalizes it (`resend-inbound.ts`). Classification of the outcome:
   *   - the message: ingested by the platform's own pipeline;
   *   - `null` ("not now", the provider retries): EVERY status that is not proven permanent: 404, 401, 403, 429, 5xx, a redirect, a
   *     transport error or timeout, and also 400 and 409. (Resend documents a 400 `validation_error` for an invalid or deleted API
   *     key on every non-sending endpoint, and 409 `resource_locked` as "retry after a short delay": acknowledging either as
   *     permanent would silently lose mail after a key rotation. The id was validated locally, so a 400 is far more likely our
   *     credential than the request.) Every failure is counted by kind in `email_fetch_failure_total`;
   *   - `{ permanent }`: 422 (documented `invalid_parameter` / `missing_required_*`: the request itself is wrong), 403
   *     `email_above_quota` (documented: "the received email's content can't be retrieved because it was over quota when received",
   *     not retryable), an answer that is not a message (or names another id), an oversized answer, a message with nobody it was
   *     received for. Resend documents that receiving needs a FULL-ACCESS key (a send-only key is a 401 `restricted_api_key`).
   * No URL in the response (`raw.download_url`, attachment URLs) is ever requested. Never throws.
   */
  async fetchInboundEmail(providerRef: string): Promise<InboundFetchResult> {
    // The id becomes a URL path segment: only the characters Resend ids use are allowed, so nothing can alter the path.
    if (!RECEIVED_ID.test(providerRef)) return { permanent: "malformed" };
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), RESEND_FETCH_TIMEOUT_MS);
    try {
      const response = await this.#fetch(`${RESEND_RECEIVING_URL}/${providerRef}?html_format=cid`, {
        method: "GET",
        headers: { Authorization: `Bearer ${this.#apiKey.reveal()}`, Accept: "application/json" },
        redirect: "manual",
        signal: timeout.signal,
      });
      const status = response.status;
      if (status >= 200 && status < 300) {
        const text = await readBounded(response, MAX_RECEIVED_RESPONSE_BYTES);
        if (text === null) return { permanent: "too_large" };
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          return { permanent: "malformed" };
        }
        return normalizeReceivedEmail(json, providerRef);
      }
      if (status === 403 && errorName(await readBounded(response, 4096)) === "email_above_quota") {
        metrics.increment("email_fetch_failure_total", { kind: "over_quota" });
        return { permanent: "over_quota" };
      }
      if (status === 422) {
        metrics.increment("email_fetch_failure_total", { kind: "rejected" });
        return { permanent: "rejected" };
      }
      metrics.increment("email_fetch_failure_total", { kind: fetchFailureKind(status) });
      return null;
    } catch {
      metrics.increment("email_fetch_failure_total", { kind: "transport" });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async sendEmail(message: OutboundEmail, options?: { signal?: AbortSignal }): Promise<SendResult> {
    // Header injection is refused before anything leaves the process (same rule as every adapter).
    try {
      assertSafeHeaderValue("From", message.from.name);
      assertSafeHeaderValue("Subject", message.subject);
      assertSafeHeaderValue("Message-ID", message.messageId);
      if (message.inReplyTo) assertSafeHeaderValue("In-Reply-To", message.inReplyTo);
      for (const reference of message.references) assertSafeHeaderValue("References", reference);
    } catch {
      return { ok: false, retryable: false, code: "unsafe_header" };
    }
    if (message.idempotencyKey.length < 1 || message.idempotencyKey.length > 256) {
      return { ok: false, retryable: false, code: "invalid_idempotency_key" };
    }

    const headers: Record<string, string> = { "Message-ID": message.messageId };
    if (message.inReplyTo) headers["In-Reply-To"] = message.inReplyTo;
    if (message.references.length > 0) headers.References = message.references.join(" ");
    const body = {
      from: formatFrom(message.from.address, message.from.name),
      to: [message.to],
      subject: message.subject,
      text: message.text,
      headers,
      // Our send id comes back on every event about this email, so a receipt is cross-checked against it.
      ...(TAG_VALUE.test(message.idempotencyKey)
        ? { tags: [{ name: "send_id", value: message.idempotencyKey }] }
        : {}),
    };

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.#timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([timeout.signal, options.signal])
      : timeout.signal;
    let response: Response;
    try {
      response = await this.#fetch(RESEND_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey.reveal()}`,
          "Content-Type": "application/json",
          "Idempotency-Key": message.idempotencyKey,
        },
        body: JSON.stringify(body),
        // Never follow a redirect: it would forward the credential to wherever it points.
        redirect: "manual",
        signal,
      });
    } catch {
      // The request may or may not have reached Resend (a timeout, a reset after the request was written): ambiguous, whatever
      // the cause. A connection that was refused outright is also reported this way; the same-key retry makes that harmless.
      clearTimeout(timer);
      return {
        ok: false,
        ambiguous: true,
        code: timeout.signal.aborted ? "timeout" : "network_error",
      };
    }

    try {
      if (response.status >= 200 && response.status < 300) {
        const text = await readBounded(response, MAX_RESPONSE_BYTES);
        let id: unknown;
        try {
          id = text ? (JSON.parse(text) as { id?: unknown }).id : undefined;
        } catch {
          id = undefined;
        }
        // Accepted, but the answer is unusable: Resend may hold the email. The same-key retry returns the original id.
        if (typeof id !== "string" || !PROVIDER_ID.test(id)) {
          return { ok: false, ambiguous: true, code: "malformed_response" };
        }
        return { ok: true, providerMessageId: id };
      }
      const name = errorName(await readBounded(response, MAX_ERROR_BODY_BYTES).catch(() => null));
      return classifyHttpFailure(response.status, name);
    } catch {
      return {
        ok: false,
        ambiguous: true,
        code: timeout.signal.aborted ? "timeout" : "network_error",
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Builds the adapter from the validated environment, or null when the credentials are not usable (the caller then has NO
 * provider: nothing is sent, nothing falls back to the fake). Role-neutral on purpose: the worker has no webhook secret.
 */
export function createResendProvider(env: {
  EMAIL_PROVIDER_API_KEY?: string | undefined;
  EMAIL_WEBHOOK_SECRET?: string | undefined;
  EMAIL_PLATFORM_DOMAIN?: string | undefined;
}): ResendEmailProvider | null {
  const apiKey = env.EMAIL_PROVIDER_API_KEY?.trim();
  if (!apiKey || !/^re_[\x21-\x7e]{6,500}$/.test(apiKey)) return null;
  const secret = env.EMAIL_WEBHOOK_SECRET?.trim();
  if (secret && decodeSigningSecret(secret) === null) return null;
  return new ResendEmailProvider({
    apiKey: new SecretValue(apiKey),
    webhookSecret: secret ? new SecretValue(secret) : null,
    platformDomain: env.EMAIL_PLATFORM_DOMAIN ?? null,
  });
}
