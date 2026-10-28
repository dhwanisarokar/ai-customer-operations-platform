import { NextResponse } from "next/server";
import { rejectHeldSchema } from "@/features/email/schemas";
import { requireOrganizationContext } from "@/server/auth/context";
import { rejectHeldMessage } from "@/server/email/held-review";
import { apiHandler, parseJsonBody } from "@/server/http/handler";
import { parseUuidParam } from "@/server/http/params";

type Params = { heldId: string };

/** Staff (`manage_email`): close the message as spam or not-for-support. Terminal; creates nothing. */
export const POST = apiHandler<Params>(async (request, { params }) => {
  const ctx = await requireOrganizationContext();
  const id = parseUuidParam((await params).heldId, "Held message");
  const input = await parseJsonBody(request, rejectHeldSchema);
  return NextResponse.json({ message: await rejectHeldMessage(ctx, id, input) });
});
