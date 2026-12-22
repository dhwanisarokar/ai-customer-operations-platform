import { SignOutButton } from "@clerk/nextjs";
import { Layers, LogOut } from "lucide-react";
import Link from "next/link";
import { DashboardNav } from "@/components/shared/dashboard-nav";
import { MobileNav } from "@/components/shared/mobile-nav";
import { InboxRealtime } from "@/features/conversations/hooks/use-inbox-realtime";
import { OrganizationSwitcher } from "@/features/organizations/components/organization-switcher";
import { QueryProvider } from "@/lib/query/query-provider";
import { getDashboardContext } from "@/server/auth/page-context";
import { listOrganizationsForUser } from "@/server/services/organizations";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const ctx = await getDashboardContext();
  if (!ctx) return <QueryProvider organizationId={null}>{children}</QueryProvider>;
  const organizations = await listOrganizationsForUser(ctx.user);
  const switcher = (
    <OrganizationSwitcher
      organizations={organizations.map(({ id, name }) => ({ id, name }))}
      activeId={ctx.organization.id}
    />
  );
  const name = ctx.user.name || ctx.user.email;
  const account = (
    <div className="m-4 mt-auto flex items-center gap-2 border-t border-white/15 pt-5 pb-1">
      <span
        aria-hidden
        className="grid size-9 shrink-0 place-items-center rounded-full bg-teal-800 font-semibold text-teal-100"
      >
        {name.charAt(0).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{name}</p>
        <p className="text-xs text-teal-100/75 capitalize">{ctx.membership.role.toLowerCase()}</p>
      </div>
      <SignOutButton redirectUrl="/">
        <button
          type="button"
          aria-label="Sign out"
          title="Sign out"
          className="rounded-md p-2 text-white/80 hover:bg-white/10"
        >
          <LogOut className="size-4" />
        </button>
      </SignOutButton>
    </div>
  );
  return (
    <QueryProvider organizationId={ctx.organization.id}>
      <InboxRealtime />
      <div className="flex h-dvh flex-col xl:flex-row">
        <aside className="hidden w-60 shrink-0 flex-col overflow-y-auto bg-[#103835] text-white xl:flex">
          <Link
            href="/dashboard"
            className="flex items-center gap-2.5 px-6 pt-7 pb-6 text-lg font-semibold tracking-tight"
          >
            <span className="grid size-8 place-items-center rounded-lg bg-teal-200 text-teal-950">
              <Layers className="size-5" />
            </span>
            Customer Ops
          </Link>
          <div className="mx-4 mb-4">{switcher}</div>
          <DashboardNav />
          {account}
        </aside>
        <header className="flex shrink-0 items-center gap-3 bg-[#103835] px-4 py-3 text-white xl:hidden">
          <MobileNav>{account}</MobileNav>
          <Link href="/dashboard" className="hidden items-center gap-2 font-semibold sm:flex">
            <Layers className="size-5 text-teal-200" />
            Customer Ops
          </Link>
          <div className="ml-auto max-w-60 min-w-0 flex-1">{switcher}</div>
        </header>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">{children}</div>
      </div>
    </QueryProvider>
  );
}
