import { z } from "zod";
import { MAX_ADDRESS_LENGTH, normalizeEmailAddress } from "./address";
import {
  MAX_INBOUND_ATTACHMENTS,
  MAX_INBOUND_RECIPIENTS,
  MAX_INBOUND_REFERENCES,
  MAX_INBOUND_SUBJECT_CHARS,
  MAX_INBOUND_TEXT_CHARS,
  type InboundFetchResult,
  type InboundSignals,
  type NormalizedInboundEmail,
} from "./provider";
import { PROVIDER_VERDICTS, type ProviderVerdict, type ProviderVerdicts } from "./sender-auth";

/**
 * Resend inbound -> the platform's `NormalizedInboundEmail` (Phase F). Pure: no network, no database, no secrets.
 *
 * THE DOCUMENTED CONTRACT (resend.com/docs/webhooks/emails/received and .../api-reference/emails/retrieve-received-email):
 *   - the `email.received` webhook carries METADATA ONLY ("Webhooks do not include the email body, headers, or attachments");
 *     the message is fetched with `GET https://api.resend.com/emails/receiving/{id}` (Bearer key; `?html_format=cid` keeps
 *     inline images as `cid:` references instead of inlining them as base64);
 *   - the response has `id`, `from` (a bare address), `to`, `cc`, `bcc`, `reply_to`, `received_for` ("recipient addresses taken from
 *     the `for` clause of the `Received` headers"), `subject`, `text`, `html`, `headers` (an OBJECT keyed by lower-case header name,
 *     string values), `message_id`, `created_at`, `attachments` (metadata: `id`, `filename`, `content_type`, `content_disposition`,
 *     `content_id`, `size`), `raw` (a signed download URL) and `authentication` (`spf`, `dkim`, `dmarc` VERDICTS).
 *
 * DECISIONS THAT FOLLOW FROM IT, each one a deliberate refusal to guess:
 *   - ROUTING uses `received_for` and nothing else. `to`, `cc`, `bcc` and `reply_to` are headers the sender chose; they are kept
 *     only as display metadata. No `received_for` (a message to several recipients has no single `for` clause) means the message
 *     is NOT routable and is acknowledged and ignored; an organization is never guessed.
 *   - SENDER AUTHENTICATION is always reported as `none`. The platform's contract (sender-auth.ts) refuses bare verdicts and has
 *     no DMARC field on purpose: it needs the DOMAIN that passed, and Resend documents only verdicts. So every Resend message is
 *     HELD for review (`UNAUTHENTICATED_SENDER`) and never becomes a customer or a conversation until a sandbox check establishes
 *     a source of domain evidence. `extractSenderAuth` is the single place that will change then.
 *   - ATTACHMENTS are metadata only (the platform never downloads them). `raw.download_url`, attachment download URLs and every
 *     other URL in the response are NEVER fetched: their origin and authentication are not documented.
 *   - HTML is reduced to plain text (the platform never renders email HTML) only when there is no `text`.
 *   - Headers the response exposes can only make a message LESS likely to become a conversation (automation signals) or supply
 *     threading ids that the platform validates inside the organization; an absent or oddly shaped header is "unknown".
 */

export const MAX_HTML_CHARS = 500_000;
const MAX_HEADER_VALUE_CHARS = 8_000;

const attachment = z.object({
  filename: z.string().nullable().optional(),
  content_type: z.string().nullable().optional(),
  size: z.number().nullable().optional(),
});

const received = z.object({
  id: z.string().min(1).max(256),
  from: z.string().min(1).max(1_000),
  to: z.array(z.string()).nullable().optional(),
  cc: z.array(z.string()).nullable().optional(),
  received_for: z.array(z.string()).nullable().optional(),
  subject: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  headers: z.record(z.string(), z.unknown()).nullable().optional(),
  message_id: z.string().nullable().optional(),
  created_at: z.string().min(1).max(64),
  attachments: z.array(attachment).nullable().optional(),
  // Verdicts only (documented): read by `extractProviderVerdicts` and by nothing that decides.
  authentication: z.unknown().optional(),
});

/** `Name <a@b>` or `a@b` -> the normalized bare address, or null when it is not one plain address. */
export function bareAddress(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 1_000) return null;
  const angled = /<([^<>]{3,320})>\s*$/.exec(raw);
  const candidate = normalizeEmailAddress(angled ? angled[1] : raw);
  return candidate && candidate.length <= MAX_ADDRESS_LENGTH ? candidate : null;
}

function addresses(list: readonly string[] | null | undefined): string[] {
  const out = new Set<string>();
  for (const entry of list ?? []) {
    const address = bareAddress(entry);
    if (address) out.add(address);
    if (out.size >= MAX_INBOUND_RECIPIENTS) break;
  }
  return [...out];
}

/** The values of one header, whatever shape the object gives them (one string, or a list of strings); anything else is none. */
function headerValues(headers: Record<string, unknown> | null | undefined, name: string): string[] {
  if (!headers) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      if (typeof item === "string" && item.length <= MAX_HEADER_VALUE_CHARS) out.push(item);
    }
  }
  return out;
}

const RFC_ID = /<[^<>\s]{1,500}>/g;

/** The display name of the From header, when it has one. Untrusted text; the platform cleans it again. */
function displayName(headers: Record<string, unknown> | null | undefined): string | null {
  const [from] = headerValues(headers, "from");
  if (!from) return null;
  const at = from.indexOf("<");
  if (at <= 0) return null;
  const name = from
    .slice(0, at)
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .trim();
  return name ? name.slice(0, 200) : null;
}

/** Automation facts from the headers the API exposes (see `inbound-classification.ts`, which interprets them). */
export function extractSignals(
  headers: Record<string, unknown> | null | undefined,
): InboundSignals | undefined {
  if (!headers) return undefined;
  const cap = (values: string[]) => values.map((v) => v.slice(0, 200)).slice(0, 20);
  const contentType = headerValues(headers, "content-type")[0] ?? "";
  const report = /^\s*multipart\/report\b[^]*?\breport-type\s*=\s*"?([A-Za-z0-9._-]{1,100})/i.exec(
    contentType,
  );
  const returnPath = headerValues(headers, "return-path")[0];
  return {
    autoSubmitted: cap(headerValues(headers, "auto-submitted")),
    precedence: cap(headerValues(headers, "precedence")),
    listHeaders: ["list-id", "list-unsubscribe", "list-post"].some(
      (name) => headerValues(headers, name).length > 0,
    ),
    // Only reported when the header is there: its absence is "unknown", never "not a bounce".
    envelopeFrom: returnPath === undefined ? null : returnPath.slice(0, MAX_ADDRESS_LENGTH),
    reportType: report ? report[1].toLowerCase() : null,
  };
}

/**
 * Sender authentication for a Resend message: ALWAYS "none". Resend documents verdicts (`authentication.spf`, `.dkim`, `.dmarc`)
 * but not the domains they passed for, and the platform's contract does not accept a verdict without one (sender-auth.ts; the
 * platform decides alignment itself). Mapping a DMARC "pass" to an aligned pass would hand that decision to the provider. The
 * consequence is deliberate: every message is held for review. Replace this function, and only this one, when the sandbox
 * verification (docs/email-provider-readiness.md) establishes where trustworthy domain evidence comes from.
 */
export function extractSenderAuth(): NormalizedInboundEmail["senderAuth"] {
  return { spf: { result: "none", domain: null }, dkim: [] };
}

/**
 * Resend's documented `authentication` object (`spf`, `dkim`, `dmarc`, each a verdict string) reduced to the closed set the platform
 * stores. Pure and total: a missing object or entry is "absent", anything outside the documented values (or not a string) is
 * "unrecognized". It is NOT sender evidence (no domain), and nothing may use it to authenticate a sender.
 */
export function extractProviderVerdicts(raw: unknown): ProviderVerdicts {
  const object = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const one = (value: unknown): ProviderVerdict => {
    if (value === undefined || value === null) return "absent";
    return typeof value === "string" &&
      (PROVIDER_VERDICTS as readonly string[]).includes(value) &&
      value !== "absent" &&
      value !== "unrecognized"
      ? (value as ProviderVerdict)
      : "unrecognized";
  };
  return { spf: one(object.spf), dkim: one(object.dkim), dmarc: one(object.dmarc) };
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
const BLOCK = new Set([
  "p",
  "div",
  "br",
  "li",
  "ul",
  "ol",
  "tr",
  "table",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "hr",
  "section",
  "article",
]);
const DROP = new Set(["script", "style", "head", "title", "noscript", "template"]);

/**
 * HTML -> plain text in ONE LINEAR PASS (no regular expression can backtrack on hostile input). Tags are dropped (block tags
 * become line breaks), `script`/`style`/`head` contents are dropped, an unterminated drop-element drops the rest, and only the
 * five basic entities and numeric references are decoded. The result is plain text that is stored and shown as text; this is not
 * a sanitizer for rendering HTML and must never be treated as one.
 */
export function htmlToText(html: string): string {
  const source = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  // Same length as `source` (ASCII-only lower-casing), computed ONCE so every search below stays linear overall.
  const lower = source.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
  let out = "";
  let i = 0;
  while (i < source.length && out.length <= MAX_INBOUND_TEXT_CHARS * 2) {
    const lt = source.indexOf("<", i);
    if (lt === -1) {
      out += decode(source.slice(i));
      break;
    }
    out += decode(source.slice(i, lt));
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const gt = source.indexOf(">", lt + 1);
    if (gt === -1) break; // an unterminated tag: nothing after it is trustworthy text
    const inner = source.slice(lt + 1, gt);
    const closing = inner.startsWith("/");
    const name = /^\/?\s*([A-Za-z][A-Za-z0-9-]{0,30})/.exec(inner)?.[1]?.toLowerCase() ?? "";
    i = gt + 1;
    if (!closing && DROP.has(name)) {
      const close = lower.indexOf(`</${name}`, i);
      if (close === -1) break;
      const closeEnd = source.indexOf(">", close);
      i = closeEnd === -1 ? source.length : closeEnd + 1;
      continue;
    }
    if (BLOCK.has(name)) out += "\n";
  }
  return out
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decode(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,6});/g,
    (whole, body: string) => {
      if (body.startsWith("#")) {
        const code =
          body[1] === "x" || body[1] === "X"
            ? parseInt(body.slice(2), 16)
            : parseInt(body.slice(1), 10);
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
          ? String.fromCodePoint(code)
          : " ";
      }
      return ENTITIES[body.toLowerCase()] ?? whole;
    },
  );
}

const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

/** Neutralizes NUL and other control characters; the platform cleans again, this keeps the schema from rejecting the whole message. */
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
const noControls = (text: string) =>
  text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");

/**
 * One fetched response -> a normalized message, or a PERMANENT refusal. `requestedId` is the id the verified webhook named: a
 * response about another message is never believed.
 */
export function normalizeReceivedEmail(raw: unknown, requestedId: string): InboundFetchResult {
  const parsed = received.safeParse(raw);
  if (!parsed.success || parsed.data.id !== requestedId) return { permanent: "malformed" };
  const email = parsed.data;

  const from = bareAddress(email.from);
  const receivedAt = new Date(email.created_at);
  if (!from || Number.isNaN(receivedAt.getTime())) return { permanent: "malformed" };

  // Routing authority: where Resend says the message was received FOR. Nothing else decides the organization.
  const deliveredTo = addresses(email.received_for);
  if (deliveredTo.length === 0) return { permanent: "unroutable" };

  const headers = email.headers ?? undefined;
  const html = email.html ?? "";
  const text = email.text && email.text.trim() !== "" ? email.text : html ? htmlToText(html) : "";

  const inReplyTo = (headerValues(headers, "in-reply-to").join(" ").match(RFC_ID) ?? [])[0] ?? null;
  const references = [
    ...new Set(headerValues(headers, "references").join(" ").match(RFC_ID) ?? []),
  ].slice(-MAX_INBOUND_REFERENCES);
  const messageId = email.message_id
    ? (email.message_id.match(RFC_ID)?.[0] ??
      (/^[^\s<>@]{1,300}@[^\s<>]{1,200}$/.test(email.message_id) ? `<${email.message_id}>` : null))
    : null;

  const to = addresses(email.to);
  return {
    providerMessageId: `resend:${email.id}`,
    messageId,
    inReplyTo,
    references,
    from,
    fromName: displayName(headers),
    deliveredTo,
    // The To header is display metadata (the schema needs one); when it names nobody usable the routed recipient stands in.
    to: to.length > 0 ? to : deliveredTo,
    cc: addresses(email.cc),
    subject: cut(oneLine(email.subject ?? ""), MAX_INBOUND_SUBJECT_CHARS),
    text: cut(noControls(text), MAX_INBOUND_TEXT_CHARS),
    receivedAt,
    // The platform classifies from `signals` itself; the adapter has no separate verdict, and absent signals are "unknown".
    automated: false,
    signals: extractSignals(headers),
    senderAuth: extractSenderAuth(),
    authVerdicts: extractProviderVerdicts(email.authentication),
    attachments: (email.attachments ?? []).slice(0, MAX_INBOUND_ATTACHMENTS).map((item) => ({
      filename: cut(oneLine(item.filename ?? ""), 255),
      contentType: cut(oneLine(item.content_type ?? ""), 200),
      size:
        Number.isFinite(item.size) && (item.size ?? 0) > 0 ? Math.floor(item.size as number) : 0,
    })),
  };
}
