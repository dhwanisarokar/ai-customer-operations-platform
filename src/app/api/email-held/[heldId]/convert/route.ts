import { NextResponse } from "next/server";
import { convertHeldSchema } from "@/features/email/schemas";
import { requireOrganizationContext } from "@/server/auth/context";
import { convertHeldMessage } from "@/server/email/held-review";
import { apiHandler, parseJsonBody } from "@/server/http/handler";
import { parseUuidParam } from "@/server/http/params";

type Params = { heldId: string };

/**
 * Staff (`manage_email` plus the permission of what the chosen mode creates or changes): the ONLY way a held message becomes
 * a customer, conversation or message. The body names the mode and, for the existing-record modes, the record; the
 * organization and the actor always come from the session. Repeating the same request returns the same result.
 */
export const POST = apiHandler<Params>(async (request, { params }) => {
  const ctx = await requireOrganizationContext();
  const id = parseUuidParam((await params).heldId, "Held message");
  const input = await parseJsonBody(request, convertHeldSchema);
  return NextResponse.json(await convertHeldMessage(ctx, id, input));
});
