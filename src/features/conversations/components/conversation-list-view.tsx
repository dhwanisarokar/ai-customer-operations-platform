"use client";

import Link from "next/link";
import { EmptyState } from "@/components/shared/empty-state";
import { Pagination } from "@/components/shared/pagination";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { ConversationListResponse } from "../api/types";
import { useConversations } from "../hooks/queries";
import { inboxHref, type InboxViewId } from "../inbox-params";
import type { ListConversationsQuery } from "../schemas";
import { CHANNELS } from "./conversation-badges";
import { ConversationList } from "./conversation-list";

type Props = {
  query: ListConversationsQuery;
  /** Where the user is in the inbox, used to build links that keep the current view and search. */
  current: {
    channel?: ListConversationsQuery["channel"];
    view: InboxViewId;
    q: string;
    page: number;
    c: string | null;
    customer: string | null;
  };
  initialData: ConversationListResponse;
  canCreate: boolean;
};

/**
 * The inbox list. The URL decides WHICH list (view, search, page); TanStack Query owns its data, so
 * status/priority/assignee/read changes made in the open conversation show up here instantly
 * (optimistic cache updates) and are reconciled with the server afterwards.
 */
export function ConversationListView({ query, current, initialData, canCreate }: Props) {
  const { data, isPending, error, refetch, isFetching, isPlaceholderData, isError } =
    useConversations(query, { initialData });

  if (isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading conversations">
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} className="h-24 w-full" />
        ))}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex flex-col gap-3" role="alert">
        <Alert variant="destructive">
          <AlertTitle>Unable to load conversations</AlertTitle>
          <AlertDescription>{error?.message ?? "Please try again."}</AlertDescription>
        </Alert>
        <Button variant="outline" className="self-start" onClick={() => refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  const filters = <ChannelFilters current={current} counts={data.channelCounts} />;
  if (data.total === 0) {
    return (
      <>
        {filters}
        {current.channel || current.q || current.view !== "open" || current.customer ? (
          <EmptyState
            title="No conversations match your filters"
            description="Try another channel, view or search."
            action={
              <Link href="/dashboard/inbox" className={buttonVariants({ variant: "outline" })}>
                Back to Open
              </Link>
            }
          />
        ) : (
          <EmptyState
            title="No conversations yet"
            description="Start a conversation with a customer to see it here."
            action={
              canCreate ? (
                <Link href="/dashboard/inbox/new" className={buttonVariants()}>
                  New conversation
                </Link>
              ) : undefined
            }
          />
        )}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {filters}
      {isError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            Could not refresh the list. Showing the last loaded data.
          </AlertDescription>
        </Alert>
      ) : null}
      <div
        aria-busy={isFetching}
        className={cn("transition-opacity", isPlaceholderData && "opacity-60")}
      >
        <ConversationList
          conversations={data.items}
          selectedId={current.c}
          hrefFor={(id) => inboxHref(current, { c: id })}
        />
      </div>
      <Pagination
        page={data.page}
        pageSize={data.pageSize}
        total={data.total}
        totalPages={data.totalPages}
        hrefForPage={(page) => inboxHref({ ...current, c: null }, { page })}
      />
    </div>
  );
}

function ChannelFilters({
  current,
  counts,
}: {
  current: Props["current"];
  counts: ConversationListResponse["channelCounts"];
}) {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const channels = Object.keys(CHANNELS) as (keyof typeof CHANNELS)[];
  return (
    <nav
      aria-label="Conversation channels"
      className="bg-background sticky top-0 z-10 flex flex-wrap gap-1 pb-1"
    >
      {[undefined, ...channels].map((channel) => {
        const active = current.channel === channel;
        const Icon = channel && CHANNELS[channel].icon;
        const label = channel ? CHANNELS[channel].label : "All";
        const count = channel ? counts[channel] : total;
        return (
          <Link
            key={channel ?? "all"}
            aria-label={`${label} ${count}`}
            prefetch={false}
            href={inboxHref(current, { channel: channel ?? null, page: 1, c: null })}
            aria-current={active ? "page" : undefined}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs font-medium transition-colors",
              active
                ? "border-primary bg-primary text-primary-foreground"
                : "bg-card text-muted-foreground hover:text-foreground hover:bg-muted",
            )}
          >
            {Icon && <Icon aria-hidden className="size-3.5" />}
            {label}
            <span className="tabular-nums opacity-80">{count}</span>
          </Link>
        );
      })}
    </nav>
  );
}
