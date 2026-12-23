import { normalizeEmailAddress } from "./address";
import { classifyInbound } from "./inbound-classification";
import { inboundRecord } from "./inbound-record";
import { normalizedInboundEmailSchema } from "./provider";
import { fetchReceivedEmail, type ResendFetch } from "./resend-fetch";
import { Secret } from "./secret";

// A separate capability for one operator-configured mailbox. Never match a
// customer, thread a conversation or dispatch any outbound work here.
export async function fetchReviewRecord(ref: string, key: string, request: ResendFetch = fetch) {
  const fetched = await fetchReceivedEmail(ref, new Secret(key), request);
  if (!fetched) throw new Error("Inbound fetch unavailable");
  if ("permanent" in fetched) return { ignore: "fetch_" + fetched.permanent };
  const parsed = normalizedInboundEmailSchema.safeParse(fetched);
  if (!parsed.success) return { ignore: "malformed_message" };
  const email = parsed.data;
  const from = normalizeEmailAddress(email.from);
  if (!from) return { ignore: "invalid_sender" };
  const recipients = [...new Set(email.deliveredTo)];
  if (recipients.length !== 1) return { ignore: "ambiguous_recipient" };
  const recipient = normalizeEmailAddress(recipients[0]);
  if (!recipient) return { ignore: "unknown_recipient" };
  if (from.endsWith("@" + recipient.split("@")[1])) return { ignore: "loop" };
  const classification = classifyInbound({
    from,
    adapterAutomated: email.automated,
    signals: email.signals,
  });
  if (classification.kind !== "ordinary") return { ignore: "automated" };
  const { metadata, body, authenticated } = inboundRecord(email, from);
  // The current adapter only supplies verdicts without aligned domain evidence.
  // Stop if this changes instead of mislabelling a verified sender.
  if (authenticated) throw new Error("Unexpected sender evidence");
  return { recipient, ...metadata, body };
}
