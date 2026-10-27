import { createHmac } from "node:crypto";
import { vi } from "vitest";
import type { ResendFetch } from "@/server/email/resend-provider";

/**
 * Offline test doubles for the Resend adapter. NOTHING here, and nothing in the tests that use it, can reach the network: the adapter
 * only ever gets the mock below, and `forbidNetwork` makes any stray global `fetch` fail the test loudly.
 */

/** Any call to the real global fetch fails the test (call it in `beforeEach`; `vi.unstubAllGlobals()` in `afterEach`). */
export function forbidNetwork() {
  const blocked = vi.fn(async (input: unknown) => {
    throw new Error(`UNEXPECTED NETWORK REQUEST in a test: ${String(input).split("?")[0]}`);
  });
  vi.stubGlobal("fetch", blocked);
  return blocked;
}

export type RecordedCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string;
  redirect: string | undefined;
};

export type MockReply = Response | Error | "hang";

/**
 * A mock `fetch` that records every request and answers from a queue (or a function). "hang" never answers and rejects with an
 * AbortError only when the adapter aborts its signal, like a real socket that is dropped by the client.
 */
export function mockResend(
  replies: MockReply[] | ((call: RecordedCall, n: number) => MockReply) = [],
) {
  const calls: RecordedCall[] = [];
  const queue = Array.isArray(replies) ? [...replies] : null;
  const fetchMock: ResendFetch = async (input, init) => {
    const rawBody = String(init.body ?? "");
    let body: unknown = null;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = null;
    }
    const call: RecordedCall = {
      url: input,
      method: String(init.method),
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      body,
      rawBody,
      redirect: init.redirect,
    };
    calls.push(call);
    const reply = queue
      ? queue.shift()
      : (replies as (c: RecordedCall, n: number) => MockReply)(call, calls.length);
    if (reply === undefined) throw new Error("mock Resend: no reply queued for this request");
    if (reply === "hang") {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          {
            once: true,
          },
        );
      });
    }
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { fetch: fetchMock, calls };
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export const accepted = (id = "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794") => json(200, { id });

/** Resend's documented error body shape is not shown on its pages; `name` is the documented error code. */
export const errorReply = (status: number, name: string) =>
  json(status, { statusCode: status, name, message: "provider text that must never be stored" });

// ---- Svix signing, written independently of the adapter from the documented algorithm -------------------------------------

/** A syntactically valid Resend signing secret: `whsec_` + base64 of 24 bytes. */
export const SIGNING_KEY = Buffer.from("0123456789abcdef01234567", "utf8");
export const WEBHOOK_SECRET = `whsec_${SIGNING_KEY.toString("base64")}`;
export const API_KEY = "re_TestKey_0123456789abcdef";

/** `${id}.${timestamp}.${body}`, HMAC-SHA256 with the base64-decoded key, base64 digest, `v1,` prefix. */
export function svixSignature(
  id: string,
  timestamp: string,
  rawBody: string,
  key: Buffer = SIGNING_KEY,
) {
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64")}`;
}

export function signedResendWebhook(
  payload: unknown,
  options: { id?: string; at?: Date; key?: Buffer } = {},
): { headers: Record<string, string>; rawBody: string } {
  const rawBody = JSON.stringify(payload);
  const id = options.id ?? `msg_${Math.random().toString(36).slice(2, 12)}`;
  const timestamp = String(Math.floor((options.at ?? new Date()).getTime() / 1000));
  return {
    headers: {
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": svixSignature(id, timestamp, rawBody, options.key),
    },
    rawBody,
  };
}

/** A Resend event payload in the documented shape (`type`, `created_at`, `data`). */
export function resendEvent(
  type: string,
  data: Record<string, unknown>,
  createdAt = new Date().toISOString(),
) {
  return {
    type,
    created_at: createdAt,
    data: { created_at: createdAt, from: "x", to: ["y"], subject: "s", ...data },
  };
}
