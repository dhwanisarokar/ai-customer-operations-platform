import { metrics } from "@/server/observability/metrics";
import { assertSafeHeaderValue } from "./address";
import type { Secret } from "./secret";
import { Secret as SecretValue } from "./secret";
import { fetchReceivedEmail, readBounded, errorName, type ResendFetch } from "./resend-fetch";
export {
  RESEND_RECEIVING_URL,
  RESEND_FETCH_TIMEOUT_MS,
  MAX_RECEIVED_RESPONSE_BYTES,
  type ResendFetch,
} from "./resend-fetch";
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
/** Shorter than the worker's own 45 s bound, so the adapter classifies a timeout itself instead of the worker doing it. */
export const RESEND_REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;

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

  fetchInboundEmail(providerRef: string): Promise<InboundFetchResult> {
    return fetchReceivedEmail(providerRef, this.#apiKey, this.#fetch, (kind) =>
      metrics.increment("email_fetch_failure_total", { kind }),
    );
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
