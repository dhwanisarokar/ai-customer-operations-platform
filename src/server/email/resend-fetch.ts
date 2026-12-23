import { normalizeReceivedEmail } from "./resend-inbound";
import type { InboundFetchResult } from "./provider";
import type { Secret } from "./secret";
export type ResendFetch = (input: string, init: RequestInit) => Promise<Response>;
/** `GET {this}/{id}?html_format=cid`: the documented "retrieve received email" endpoint. */
export const RESEND_RECEIVING_URL = "https://api.resend.com/emails/receiving";
/** The fetch of an inbound message is bounded tighter than a send: nothing is waiting on it, and a retry is free. */
export const RESEND_FETCH_TIMEOUT_MS = 15_000;
/** A received-email response larger than this is refused (inline images are requested as `cid:` references, not base64). */
export const MAX_RECEIVED_RESPONSE_BYTES = 5 * 1024 * 1024;
const RECEIVED_ID = /^[A-Za-z0-9_-]{1,256}$/;
/** Coarse, low-cardinality class of a failed fetch (never provider text): what an operator needs to tell a key problem from an outage. */
function fetchFailureKind(status: number): string {
  if (status === 401 || status === 403) return "credential";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  if (status >= 300 && status < 400) return "redirect";
  return "other";
}

export async function readBounded(response: Response, max: number): Promise<string | null> {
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
export function errorName(text: string | null): string | null {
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
export async function fetchReceivedEmail(
  providerRef: string,
  apiKey: Secret,
  request: ResendFetch,
  onFailure?: (kind: string) => void,
): Promise<InboundFetchResult> {
  // The id becomes a URL path segment: only the characters Resend ids use are allowed, so nothing can alter the path.
  if (!RECEIVED_ID.test(providerRef)) return { permanent: "malformed" };
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), RESEND_FETCH_TIMEOUT_MS);
  try {
    const response = await request(`${RESEND_RECEIVING_URL}/${providerRef}?html_format=cid`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey.reveal()}`, Accept: "application/json" },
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
      onFailure?.("over_quota");
      return { permanent: "over_quota" };
    }
    if (status === 422) {
      onFailure?.("rejected");
      return { permanent: "rejected" };
    }
    onFailure?.(fetchFailureKind(status));
    return null;
  } catch {
    onFailure?.("transport");
    return null;
  } finally {
    clearTimeout(timer);
  }
}
