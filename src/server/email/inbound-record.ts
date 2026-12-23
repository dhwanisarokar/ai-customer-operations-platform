import {
  cleanAddressList,
  cleanAttachments,
  cleanBody,
  cleanDisplayName,
  rawSubject,
  validRfcId,
  validRfcIds,
} from "./inbound-content";
import type { NormalizedInboundEmail } from "./provider";
import { evaluateSenderAuth, evidenceLevel } from "./sender-auth";

/** Shared plain text and allowlisted metadata for the staff review queue and inbox. */
export function inboundRecord(email: NormalizedInboundEmail, from: string) {
  const body = cleanBody(email.text);
  const subject = rawSubject(email.subject);
  const inReplyTo = validRfcId(email.inReplyTo);
  const references = validRfcIds(email.references);
  const messageId = validRfcId(email.messageId);
  const attachments = cleanAttachments(email.attachments);
  // Everything stored from the headers is cleaned: a control character in a stored value would later be copied
  // into a mail header (outbound) or break the insert, and a NUL byte would make the database reject the row.
  const fromName = cleanDisplayName(email.fromName);
  const toAddresses = cleanAddressList(email.to);
  const ccAddresses = cleanAddressList(email.cc);

  const auth = evaluateSenderAuth(from, email.senderAuth);
  // What the stored detail adds to the platform's own judgement: how much evidence there was and, when the provider gave only
  // verdicts, those verdicts (for the reviewer; nothing decides by them).
  const authDetail = {
    ...auth.detail,
    evidence: evidenceLevel(email.senderAuth, email.authVerdicts),
    ...(email.authVerdicts ? { providerVerdicts: email.authVerdicts } : {}),
  };

  return {
    body,
    authenticated: auth.authenticated,
    metadata: {
      providerMessageId: email.providerMessageId,
      rfcMessageId: messageId,
      inReplyTo,
      references,
      fromAddress: from,
      fromName,
      toAddresses,
      ccAddresses,
      subject,
      spf: auth.spf,
      dkim: auth.dkim,
      authDetail: authDetail,
      attachments,
      receivedAt: email.receivedAt,
    },
  };
}
