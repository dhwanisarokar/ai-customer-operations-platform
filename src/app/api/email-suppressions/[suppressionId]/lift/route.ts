import { NextResponse } from "next/server";
import { liftSuppressionSchema } from "@/features/email/schemas";
import { requireOrganizationContext } from "@/server/auth/context";
import { liftSuppression } from "@/server/email/suppression";
import { apiHandler, parseJsonBody } from "@/server/http/handler";
import { parseUuidParam } from "@/server/http/params";

type Params = { suppressionId: string };

/**
 * Staff (`manage_email`, the caller's organization only): allow an address to be emailed again. The body is only the reason
 * (required, audited). 404 for an unknown id, another organization's id or an entry that was already lifted.
 */
export const POST = apiHandler<Params>(async (request, { params }) => {
  const ctx = await requireOrganizationContext();
  const id = parseUuidParam((await params).suppressionId, "Suppression");
  const input = await parseJsonBody(request, liftSuppressionSchema);
  await liftSuppression(ctx, id, input);
  return NextResponse.json({ lifted: true });
});
