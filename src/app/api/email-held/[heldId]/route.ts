import { NextResponse } from "next/server";
import { requireOrganizationContext } from "@/server/auth/context";
import { getHeldMessage } from "@/server/email/held-review";
import { apiHandler } from "@/server/http/handler";
import { parseUuidParam } from "@/server/http/params";

type Params = { heldId: string };

/**
 * Staff (`manage_email`): one held message as plain text with its review history. 404 for an unknown id or another
 * organization's id. Viewing changes nothing.
 */
export const GET = apiHandler<Params>(async (_request, { params }) => {
  const ctx = await requireOrganizationContext();
  const id = parseUuidParam((await params).heldId, "Held message");
  return NextResponse.json({ message: await getHeldMessage(ctx, id) });
});
