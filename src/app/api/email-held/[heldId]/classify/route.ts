import { NextResponse } from "next/server";
import { classifyHeldSchema } from "@/features/email/schemas";
import { requireOrganizationContext } from "@/server/auth/context";
import { classifyHeldMessage } from "@/server/email/held-review";
import { apiHandler, parseJsonBody } from "@/server/http/handler";
import { parseUuidParam } from "@/server/http/params";

type Params = { heldId: string };

/** Staff (`manage_email`): record what the message is. Creates and links nothing. 409 once the message is closed. */
export const POST = apiHandler<Params>(async (request, { params }) => {
  const ctx = await requireOrganizationContext();
  const id = parseUuidParam((await params).heldId, "Held message");
  const input = await parseJsonBody(request, classifyHeldSchema);
  return NextResponse.json({ message: await classifyHeldMessage(ctx, id, input) });
});
