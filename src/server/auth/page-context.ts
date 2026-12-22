import { cache } from "react";
import { redirect } from "next/navigation";
import { requireOrganizationContext, type OrganizationContext } from "@/server/auth/context";
import { NotFoundError, UnauthorizedError } from "@/server/errors";

/** Share one verified membership across the layout and page. Only onboarding allows no organization. */
export const getDashboardContext = cache(async (): Promise<OrganizationContext | null> => {
  try {
    return await requireOrganizationContext();
  } catch (error) {
    if (error instanceof UnauthorizedError) redirect("/sign-in");
    if (error instanceof NotFoundError) return null;
    throw error;
  }
});

export async function requirePageContext(): Promise<OrganizationContext> {
  const ctx = await getDashboardContext();
  if (!ctx) redirect("/dashboard");
  return ctx;
}
