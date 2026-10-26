import { isSystemSender } from "./inbound-content";
import type { InboundSignals } from "./provider";

/**
 * Inbound classification (Phase C): is this message a customer writing, a machine answering, or a (suspected) delivery-failure
 * notice? Pure and total: it never throws, never reads the database and never looks at the message body or the display name.
 *
 * WHAT THIS DECIDES AND WHAT IT NEVER DECIDES
 *  - It decides only whether a message may become a conversation. Anything but `ordinary` is dropped (acknowledged, never
 *    retried, nothing stored).
 *  - It NEVER decides a delivery outcome. A "suspected bounce" is a message that LOOKS like a failure notice; it arrived over
 *    the public inbound address and anyone can send one, so it can never mark a send bounced, never suppress an address and
 *    never touch a send in any way. Delivery outcomes come only from the provider's authenticated delivery notifications
 *    (`VerifiedWebhook.kind === "delivery"`, Phase A), which are correlated and applied in `delivery-receipts.ts`.
 *
 * WHAT THE EVIDENCE IS
 *  - `signals`: raw header VALUES and facts the provider adapter extracted (`InboundSignals`). They are attacker-controlled
 *    text, so they are normalized defensively here and can only ever make a message LESS likely to become a conversation.
 *  - The sender ADDRESS (never the display name) for mail-system senders. Spoofable, which is fine for the one decision made
 *    here (ignore it); it would not be fine for anything else.
 *  - A missing signal is "unknown", never "human": an absent header or an absent envelope sender changes nothing, and the
 *    existing sender-authentication check (spoofed From -> held) keeps applying to everything that is not dropped.
 *  - The adapter's own `automated` verdict can only add to the picture (it stays sticky): this layer never turns an
 *    adapter-flagged message back into an ordinary one.
 */

export type AutomatedReason =
  "auto_submitted" | "precedence" | "mailing_list" | "null_return_path" | "report" | "adapter_flag";

export type BounceReason = "delivery_status_report" | "system_sender";

export type InboundClassification =
  | { kind: "ordinary"; malformedSignals: number }
  | { kind: "automated"; reasons: AutomatedReason[]; malformedSignals: number }
  | {
      kind: "suspected_bounce";
      reasons: (BounceReason | AutomatedReason)[];
      malformedSignals: number;
    };

type Token = { ok: true; token: string } | { ok: false };

/**
 * One header value to its first token: comments in parentheses are dropped, case and surrounding space are ignored, and
 * parameters after `;` are ignored (`Auto-Submitted: auto-replied; owner=x`). Anything that is not a plain token (empty,
 * control characters, symbols) is MALFORMED: it proves nothing either way and is only counted.
 */
export function headerToken(raw: unknown): Token {
  if (typeof raw !== "string" || raw.length > 200) return { ok: false };
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(raw)) return { ok: false };
  const withoutComments = raw.replace(/\([^)]*\)/g, " ");
  const first = withoutComments.split(";")[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(first) ? { ok: true, token: first } : { ok: false };
}

/** Tokens of every occurrence of a repeated header; malformed ones are counted, not interpreted. */
function tokens(values: readonly unknown[] | undefined): { tokens: string[]; malformed: number } {
  const out: string[] = [];
  let malformed = 0;
  for (const value of values ?? []) {
    const parsed = headerToken(value);
    if (parsed.ok) out.push(parsed.token);
    else malformed += 1;
  }
  return { tokens: out, malformed };
}

/** `Precedence` values that mark mass or machine-generated mail ("list" is mailing-list traffic: handled apart). */
const BULK_PRECEDENCE = new Set(["bulk", "junk", "auto_reply", "auto-reply"]);

/**
 * The SMTP envelope sender: `""` or `<>` is the NULL reverse path (the mark of notifications, including bounces and
 * auto-replies). `null` / absent means the provider did not say: NOT a signal of any kind.
 */
export function hasNullReversePath(envelopeFrom: string | null | undefined): boolean {
  if (typeof envelopeFrom !== "string") return false;
  const value = envelopeFrom.trim();
  return value === "" || value === "<>";
}

export function classifyInbound(input: {
  /** The normalized From address (never a display name). */
  from: string;
  /** The adapter's own verdict (`NormalizedInboundEmail.automated`). */
  adapterAutomated: boolean;
  signals?: InboundSignals | undefined;
}): InboundClassification {
  const { from, adapterAutomated, signals } = input;
  const automated = new Set<AutomatedReason>();
  const bounce = new Set<BounceReason>();
  let malformedSignals = 0;

  // RFC 3834: `Auto-Submitted: no` is the only human value; every other token means a machine sent it. Repeated or
  // conflicting headers are resolved conservatively: any machine value wins over a "no".
  const auto = tokens(signals?.autoSubmitted);
  malformedSignals += auto.malformed;
  if (auto.tokens.some((token) => token !== "no")) automated.add("auto_submitted");

  const precedence = tokens(signals?.precedence);
  malformedSignals += precedence.malformed;
  if (precedence.tokens.some((token) => BULK_PRECEDENCE.has(token))) automated.add("precedence");
  // Mailing-list traffic (Precedence: list, List-Id, List-Unsubscribe): machine-relayed, never a delivery failure.
  if (precedence.tokens.includes("list") || signals?.listHeaders === true) {
    automated.add("mailing_list");
  }

  if (hasNullReversePath(signals?.envelopeFrom)) automated.add("null_return_path");

  // multipart/report: only `delivery-status` is a failure report; any other report type (read receipts, feedback
  // reports) is automated but not a bounce. A malformed report type is counted and ignored.
  if (signals?.reportType !== null && signals?.reportType !== undefined) {
    const report = headerToken(signals.reportType);
    if (!report.ok) malformedSignals += 1;
    else if (report.token === "delivery-status") bounce.add("delivery_status_report");
    else automated.add("report");
  }

  // Mail-system senders (mailer-daemon, postmaster), by ADDRESS only: enough to refuse to open a conversation, nowhere near
  // enough to believe a delivery outcome.
  if (isSystemSender(from)) bounce.add("system_sender");

  if (adapterAutomated) automated.add("adapter_flag");

  if (bounce.size > 0) {
    return { kind: "suspected_bounce", reasons: [...bounce, ...automated], malformedSignals };
  }
  if (automated.size > 0) return { kind: "automated", reasons: [...automated], malformedSignals };
  return { kind: "ordinary", malformedSignals };
}
