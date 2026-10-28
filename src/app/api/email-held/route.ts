import { NextResponse } from "next/server";
import { listHeldQuerySchema } from "@/features/email/schemas";
import { requireOrganizationContext } from "@/server/auth/context";
import { listHeldMessages } from "@/server/email/held-review";
import { apiHandler, parseQuery } from "@/server/http/handler";

/** Staff (`manage_email`, the caller's organization only): the inbound emails held for review, oldest first, paginated. */
export const GET = apiHandler(async (request) => {
  const ctx = await requireOrganizationContext();
  const query = parseQuery(request, listHeldQuerySchema);
  return NextResponse.json(await listHeldMessages(ctx, query));
});
