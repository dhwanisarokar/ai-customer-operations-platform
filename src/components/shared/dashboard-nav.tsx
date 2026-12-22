"use client";

import {
  BookOpen,
  Building2,
  Inbox,
  LayoutDashboard,
  MessagesSquare,
  Users,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

const groups = [
  {
    name: "Workspace",
    links: [
      { href: "/dashboard", label: "Overview", icon: LayoutDashboard },
      { href: "/dashboard/inbox", label: "Inbox", icon: Inbox },
      { href: "/dashboard/customers", label: "Customers", icon: Users },
    ],
  },
  {
    name: "Tools",
    links: [
      { href: "/dashboard/knowledge", label: "Knowledge base", icon: BookOpen },
      { href: "/dashboard/automations", label: "Automations", icon: Workflow },
      { href: "/dashboard/widget", label: "Channels", icon: MessagesSquare },
    ],
  },
  { name: "Organization", links: [{ href: "/dashboard/team", label: "Team", icon: Building2 }] },
];

export function DashboardNav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Main" className="flex-1 space-y-7 p-4">
      {groups.map((group) => (
        <div key={group.name}>
          <p className="mb-2 px-3 text-[11px] font-semibold tracking-[0.14em] text-teal-100/65 uppercase">
            {group.name}
          </p>
          <div className="space-y-1">
            {group.links.map(({ href, label, icon: Icon }) => {
              const active =
                pathname === href || (href !== "/dashboard" && pathname.startsWith(href + "/"));
              return (
                <Link
                  key={href}
                  href={href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-teal-200",
                    active
                      ? "bg-teal-100 text-teal-950"
                      : "text-white/80 hover:bg-white/10 hover:text-white",
                  )}
                >
                  <Icon className="size-[18px]" aria-hidden="true" />
                  {label}
                </Link>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}
