import { NextResponse } from "next/server";
import { requireOrganizationContext } from "@/server/auth/context";
import { listSuppressions } from "@/server/email/suppression";
import { apiHandler } from "@/server/http/handler";

/** Staff (`manage_email`): the addresses this organization cannot email because they bounced or complained. */
export const GET = apiHandler(async () => {
  const ctx = await requireOrganizationContext();
  return NextResponse.json({ suppressions: await listSuppressions(ctx) });
});
