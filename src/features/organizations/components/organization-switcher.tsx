"use client";

import { useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type Option = { id: string; name: string };

/**
 * Switching only stores a *preference*; the server re-verifies membership on every request, so
 * tampering with the id sent from here cannot widen access.
 */
export function OrganizationSwitcher({
  organizations,
  activeId,
}: {
  organizations: Option[];
  activeId: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items = organizations.map((o) => ({ value: o.id, label: o.name }));

  async function switchTo(organizationId: string | null) {
    if (!organizationId || organizationId === activeId) return;
    setError(null);
    setPending(true);
    try {
      const response = await fetch("/api/me/active-organization", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organizationId }),
      });
      if (!response.ok) {
        throw new Error();
      }
      // A fresh document discards the per-tab QueryClient and old organization subscriptions.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/dashboard");
    } catch {
      setError("Could not switch organization. Please try again.");
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <Select items={items} value={activeId} onValueChange={switchTo} disabled={pending}>
        <SelectTrigger
          aria-label="Switch organization"
          className="w-full min-w-0 border-white/20 bg-white/10 text-white hover:bg-white/15 data-[size=default]:h-10"
        >
          <SelectValue className="min-w-0 truncate" />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error ? (
        <p role="alert" className="text-sm text-red-200">
          {error}
        </p>
      ) : null}
    </div>
  );
}
