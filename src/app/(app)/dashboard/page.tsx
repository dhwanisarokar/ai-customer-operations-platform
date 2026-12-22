import { SignOutButton } from "@clerk/nextjs";
import {
  ArrowUpRight,
  ArrowRight,
  Clock3,
  Inbox,
  Plus,
  ChevronsUp,
  UserRoundMinus,
  MessagesSquare,
} from "lucide-react";
import Link from "next/link";
import { Button, buttonVariants } from "@/components/ui/button";
import { inboxHref } from "@/features/conversations/inbox-params";
import { fullName } from "@/features/customers/normalize";
import { ConversationVolume } from "@/features/dashboard/conversation-volume";
import { CreateOrganizationForm } from "@/features/organizations/components/create-organization-form";
import { formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";
import { requireUser } from "@/server/auth/context";
import { getDashboardContext } from "@/server/auth/page-context";
import { getDashboard } from "@/server/services/dashboard";

export const dynamic = "force-dynamic";
export const metadata = { title: "Overview | Customer Ops" };

const metrics = [
  { view: "open", label: "Open", icon: Inbox, color: "bg-teal-100 text-teal-800" },
  { view: "pending", label: "Pending", icon: Clock3, color: "bg-amber-100 text-amber-800" },
  {
    view: "unassigned",
    label: "Unassigned",
    icon: UserRoundMinus,
    color: "bg-sky-100 text-sky-800",
  },
  { view: "high", label: "High priority", icon: ChevronsUp, color: "bg-rose-100 text-rose-800" },
] as const;

const statusColor = {
  OPEN: "bg-teal-100 text-teal-900",
  PENDING: "bg-amber-100 text-amber-900",
  RESOLVED: "bg-muted text-muted-foreground",
};

async function Onboarding() {
  const user = await requireUser();
  return (
    <main className="mx-auto my-20 w-full max-w-lg space-y-5 px-5">
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="truncate">{user.email}</span>
        <SignOutButton redirectUrl="/">
          <Button variant="outline">Sign out</Button>
        </SignOutButton>
      </div>
      <div className="bg-card space-y-5 rounded-2xl border p-7 shadow-xs">
        <h1 className="text-2xl font-semibold tracking-tight">Create your first organization</h1>
        <p className="text-muted-foreground text-sm">
          Bring your team, customers and conversations together. You’ll be the owner.
        </p>
        <CreateOrganizationForm />
      </div>
    </main>
  );
}

export default async function DashboardPage() {
  const ctx = await getDashboardContext();
  if (!ctx) return <Onboarding />;
  const { counts, volume, recent, workload, now } = await getDashboard(ctx);
  const today = now.toISOString().slice(0, 10);
  const date = now.toLocaleDateString("en-US", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
  const peak = Math.max(workload[0]?.total ?? 0, counts.unassigned, 1);
  const bars = [
    { name: "Unassigned", total: counts.unassigned, userId: null },
    ...workload.slice(0, 5),
  ];
  return (
    <main className="mx-auto max-w-[90rem] space-y-5 px-4 py-6 sm:px-8 sm:py-9 2xl:px-12">
      <header className="mb-7 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">Overview</h1>
          <p className="text-muted-foreground mt-1 text-sm">
            {date} · Updated {now.toISOString().slice(11, 16)} UTC
          </p>
        </div>
        {ctx.can("create_conversations") && (
          <Link
            className={buttonVariants({ className: "h-10 px-4 shadow-sm" })}
            href="/dashboard/inbox/new"
          >
            <Plus />
            New conversation
          </Link>
        )}
      </header>
      <section
        aria-label="Current inbox"
        className="grid grid-cols-2 gap-3 sm:gap-5 lg:grid-cols-4"
      >
        {metrics.map(({ view, label, icon: Icon, color }) => (
          <Link
            key={view}
            href={inboxHref({ view })}
            className="group bg-card hover:border-primary/40 rounded-2xl border p-4 shadow-xs transition hover:shadow-sm sm:p-5"
          >
            <div className="flex items-center justify-between">
              <span className={cn("grid size-9 place-items-center rounded-xl", color)}>
                <Icon className="size-5" aria-hidden />
              </span>
              <ArrowUpRight
                aria-hidden
                className="text-muted-foreground group-hover:text-primary size-4 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
              />
            </div>
            <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="text-3xl font-semibold tracking-tight tabular-nums">
                {counts[view].toLocaleString("en-US")}
              </span>
              <span className="text-muted-foreground text-sm font-medium">{label}</span>
            </div>
          </Link>
        ))}
      </section>
      <ConversationVolume rows={volume} today={today} />
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.85fr)_minmax(19rem,1fr)]">
        <section className="bg-card min-w-0 rounded-2xl border shadow-xs">
          <header className="flex flex-wrap items-center justify-between gap-2 p-5 sm:px-6">
            <h2 className="font-semibold tracking-tight">Recent conversations</h2>
            <Link
              href={inboxHref({ view: "all" })}
              className="text-primary inline-flex items-center gap-1 text-sm font-medium hover:underline"
            >
              View inbox <ArrowRight className="size-4" />
            </Link>
          </header>
          {recent.length === 0 ? (
            <div className="text-muted-foreground grid justify-items-center gap-2 border-t px-4 py-10 text-center text-sm">
              <MessagesSquare aria-hidden />
              <p>No conversations yet</p>
              <Link href="/dashboard/customers" className="text-primary hover:underline">
                Browse customers
              </Link>
            </div>
          ) : (
            <ul>
              {recent.map((c) => {
                const name = fullName(c.customer);
                return (
                  <li key={c.id} className="border-t">
                    <Link
                      href={inboxHref({ view: "all", c: c.id })}
                      className="hover:bg-muted/50 flex items-center gap-3 px-4 py-3 sm:px-6"
                    >
                      <span
                        className="bg-accent text-accent-foreground hidden size-9 shrink-0 place-items-center rounded-full text-sm font-medium sm:grid"
                        aria-hidden
                      >
                        {name.charAt(0).toUpperCase()}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{c.subject}</p>
                        <p className="text-muted-foreground truncate text-xs">{name}</p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-3">
                        <span
                          className={cn(
                            "rounded-full px-2 py-1 text-xs font-medium capitalize",
                            statusColor[c.status],
                          )}
                        >
                          {c.status.toLowerCase()}
                        </span>
                        <time
                          dateTime={c.lastMessageAt.toISOString()}
                          className="text-muted-foreground text-right text-xs sm:w-24"
                        >
                          {formatRelative(c.lastMessageAt, now)}
                        </time>
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
        <section className="bg-card rounded-2xl border p-5 shadow-xs sm:p-6">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold tracking-tight">Team workload</h2>
            <Link
              className="text-primary text-sm font-medium hover:underline"
              href="/dashboard/team"
            >
              Team
            </Link>
          </div>
          <p className="text-muted-foreground mt-1 text-xs">
            Open and pending{workload.length > 5 ? " · Top 5 members" : ""}
          </p>
          <ul className="mt-5 space-y-4">
            {bars.map(({ name, total, userId }) => (
              <li key={userId ?? "unassigned"}>
                <div className="mb-1.5 flex justify-between gap-2 text-sm">
                  <span className="truncate">
                    {name}
                    {userId === ctx.user.id ? " (you)" : ""}
                  </span>
                  <span className="font-medium tabular-nums">{total}</span>
                </div>
                <div className="bg-muted h-1.5 rounded-full">
                  <div
                    className={cn("h-full rounded-full", userId ? "bg-chart-1" : "bg-chart-3")}
                    style={{ width: (100 * total) / peak + "%" }}
                  />
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}
