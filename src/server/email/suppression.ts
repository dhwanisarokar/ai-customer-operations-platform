import { transaction } from "@/db/client";
import type { LiftSuppressionInput } from "@/features/email/schemas";
import { createLogger } from "@/lib/logger";
import type { OrganizationContext } from "@/server/auth/context";
import { NotFoundError } from "@/server/errors";
import { metrics } from "@/server/observability/metrics";
import { emailSuppressionRepository } from "@/server/repositories/email-suppression";

const log = createLogger("email-suppression");

/**
 * What an administrator sees of one suppressed address. The reason is shown (it tells them whether the mailbox bounced or the
 * person complained), the evidence ids are not.
 */
export type SuppressionDto = {
  id: string;
  address: string;
  reason: "BOUNCE" | "COMPLAINT";
  createdAt: Date;
};

/**
 * Who may do what (no new permission: suppression is part of running the email channel, like the settings and the
 * attention view): `manage_email`, which is ADMIN and OWNER, for the CALLER'S OWN organization only. There is deliberately
 * no way to ADD a suppression by hand here (they come from provider receipts), and no way to see or touch another
 * organization's entries: every query is keyed by the caller's organization, so a foreign id is simply "not found".
 */
export async function listSuppressions(ctx: OrganizationContext): Promise<SuppressionDto[]> {
  ctx.require("manage_email");
  return emailSuppressionRepository.list(ctx.organization.id);
}

/**
 * Lifts ONE suppression, with the administrator's reason. The entry is removed and an append-only audit row (who, when, why,
 * which address and why it was suppressed) is written in the same transaction. Lifting only makes the address mailable
 * again for NEW replies: sends that already FAILED as suppressed stay failed and nothing is resent. If the provider reports
 * another bounce or complaint later, the address is suppressed again.
 */
export async function liftSuppression(
  ctx: OrganizationContext,
  suppressionId: string,
  input: LiftSuppressionInput,
): Promise<void> {
  ctx.require("manage_email");
  const organizationId = ctx.organization.id;
  const lifted = await transaction((tx) =>
    emailSuppressionRepository.lift(
      { organizationId, id: suppressionId, actorUserId: ctx.user.id, note: input.reason.trim() },
      tx,
    ),
  );
  if (!lifted) throw new NotFoundError("Suppressed address not found");
  metrics.increment("email_suppression_total", { action: "lifted" });
  // The address itself is not logged.
  log.info({ organizationId, actorId: ctx.user.id, suppressionId }, "email suppression lifted");
}
