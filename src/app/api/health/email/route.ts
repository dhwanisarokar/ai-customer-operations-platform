import { NextResponse } from "next/server";
import { checkEmailReadiness } from "@/server/email/readiness";

export const dynamic = "force-dynamic";

/**
 * Readiness of the EMAIL subsystem (not liveness): `200` when email is off or fully configured, `503` only when a provider was
 * chosen but cannot be used. Coarse states, no variable names, no values, no provider call, no database access. Point an external
 * monitor at it; do not use it as an orchestrator probe (an email problem must not take the web tier out of rotation).
 */
export async function GET() {
  const readiness = checkEmailReadiness();
  return NextResponse.json(readiness, { status: readiness.status === "ok" ? 200 : 503 });
}
