import { NextResponse } from "next/server";
import { requireOrganizationContext } from "@/server/auth/context";
import { analyzeHeldEmail } from "@/server/email/held-ai";
import { apiHandler } from "@/server/http/handler";
import { parseUuidParam } from "@/server/http/params";

export const POST = apiHandler<{ heldId: string }>(async (_request, { params }) => {
  const ctx = await requireOrganizationContext();
  const id = parseUuidParam((await params).heldId, "Held message");
  return NextResponse.json(
    { review: await analyzeHeldEmail(ctx, id) },
    { headers: { "Cache-Control": "private, no-store" } },
  );
});
