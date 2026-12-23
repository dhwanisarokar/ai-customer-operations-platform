import { TeamMembers } from "@/features/organizations/components/team-members";
import { CreateOrganizationForm } from "@/features/organizations/components/create-organization-form";
import { requirePageContext } from "@/server/auth/page-context";
import { listMembers } from "@/server/services/memberships";

export default async function TeamPage() {
  const ctx = await requirePageContext();
  const members = await listMembers(ctx);
  return (
    <main className="mx-auto max-w-4xl space-y-6 px-5 py-8 sm:px-8">
      <header>
        <h1 className="text-3xl font-semibold tracking-tight">Team</h1>
        <p className="text-muted-foreground mt-2 text-sm break-words">
          {ctx.organization.name} · {ctx.organization.slug}
        </p>
      </header>
      <TeamMembers
        key={ctx.organization.id}
        organizationId={ctx.organization.id}
        currentUserId={ctx.user.id}
        role={ctx.membership.role}
        initialMembers={members}
      />
      <section className="bg-card rounded-xl border p-5">
        <h2 className="mb-4 font-semibold">New organization</h2>
        <CreateOrganizationForm />
      </section>
    </main>
  );
}
