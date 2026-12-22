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
      <section className="bg-card rounded-xl border p-5">
        <h2 className="mb-3 font-semibold">Members ({members.length})</h2>
        <ul className="divide-y">
          {members.map((m) => (
            <li key={m.userId} className="flex items-center justify-between gap-3 py-4">
              <div className="min-w-0 text-sm break-words">
                <p className="font-medium">
                  {m.name || m.email}
                  {m.userId === ctx.user.id && " (you)"}
                </p>
                {m.name && <p className="text-muted-foreground">{m.email}</p>}
              </div>
              <span className="bg-muted rounded-md px-2 py-1 text-xs capitalize">
                {m.role.toLowerCase()}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="bg-card rounded-xl border p-5">
        <h2 className="mb-4 font-semibold">New organization</h2>
        <CreateOrganizationForm />
      </section>
    </main>
  );
}
