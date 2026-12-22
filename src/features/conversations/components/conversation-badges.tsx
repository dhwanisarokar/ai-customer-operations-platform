import { Mail, MessagesSquare, Globe, PanelsTopLeft, Hand, UserRound, Bot } from "lucide-react";
import type { ConversationJson } from "../api/types";
import { Badge } from "@/components/ui/badge";
import { priorityLabel, statusLabel } from "../event-text";

const STATUS_VARIANT = { OPEN: "default", PENDING: "secondary", RESOLVED: "outline" } as const;
const PRIORITY_VARIANT = {
  LOW: "secondary",
  NORMAL: "outline",
  HIGH: "default",
  URGENT: "destructive",
} as const;

export function ConversationStatusBadge({ status }: { status: keyof typeof STATUS_VARIANT }) {
  return <Badge variant={STATUS_VARIANT[status]}>{statusLabel(status)}</Badge>;
}

/** NORMAL is the unremarkable default, so lists only badge the priorities worth noticing. */
export function ConversationPriorityBadge({
  priority,
  showNormal = false,
}: {
  priority: keyof typeof PRIORITY_VARIANT;
  showNormal?: boolean;
}) {
  if (priority === "NORMAL" && !showNormal) return null;
  return <Badge variant={PRIORITY_VARIANT[priority]}>{priorityLabel(priority)}</Badge>;
}

export const CHANNELS = {
  EMAIL: { label: "Email", icon: Mail },
  WEB_CHAT: { label: "Web chat", icon: MessagesSquare },
  PORTAL: { label: "Portal", icon: Globe },
  IN_APP: { label: "In-app", icon: PanelsTopLeft },
} satisfies Record<ConversationJson["channel"], { label: string; icon: typeof Mail }>;

export function ConversationOriginBadges({
  channel,
  humanRequestedAt,
  handlingMode,
}: {
  channel: ConversationJson["channel"];
  humanRequestedAt: string | Date | null;
  handlingMode?: ConversationJson["handlingMode"];
}) {
  const { label, icon: Icon } = CHANNELS[channel];
  return (
    <>
      <Badge variant="outline">
        <Icon aria-hidden />
        {label}
      </Badge>
      {humanRequestedAt ? (
        <Badge variant="destructive">
          <Hand aria-hidden />
          Wants a person
        </Badge>
      ) : handlingMode === "AI" ? (
        <Badge variant="secondary">
          <Bot aria-hidden />
          AI handling
        </Badge>
      ) : handlingMode === "HUMAN" ? (
        <Badge variant="secondary">
          <UserRound aria-hidden />
          Human handling
        </Badge>
      ) : null}
    </>
  );
}
