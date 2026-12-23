"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Paperclip } from "lucide-react";
import { EmailAttachments } from "./email-attachments";
import { HeldAiReviewPanel } from "./held-ai-review";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { inboxHref } from "@/features/conversations/inbox-params";
import type { CustomerListResponse } from "@/features/customers/api/types";
import type {
  ClassifyHeldInput,
  ConvertHeldInput,
  RejectHeldInput,
} from "@/features/email/schemas";
import { fetchJson } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import type { Serialized } from "@/lib/query/serialize";
import type { HeldDetail, HeldSummary } from "@/server/email/held-review";
import type { Page } from "@/server/http/pagination";
import type { ConversationDto } from "@/server/repositories/conversations";

const base = "/api/email-held";
const key = ["staff", "held-email"] as const;
const field = "w-full rounded-md border bg-background px-3 py-2 text-sm";
const label = (s: string) => s.toLowerCase().replaceAll("_", " ");
type Message = Serialized<HeldDetail>;
type Action =
  | { kind: "classify"; body: ClassifyHeldInput }
  | { kind: "reject"; body: RejectHeldInput }
  | { kind: "convert"; body: ConvertHeldInput };

export function HeldReview() {
  const [status, setStatus] = useState("AWAITING_REVIEW,REVIEWED");
  const [page, setPage] = useState(1);
  const [id, select] = useState("");
  const list = useQuery({
    queryKey: [...key, "list", status, page],
    queryFn: ({ signal }) =>
      fetchJson<Serialized<Page<HeldSummary>>>(
        base + "?pageSize=10&page=" + page + "&status=" + status,
        { signal },
      ),
  });
  const detail = useQuery({
    queryKey: [...key, id],
    enabled: !!id,
    gcTime: 0,
    queryFn: ({ signal }) => fetchJson<{ message: Message }>(base + "/" + id, { signal }),
  });
  function navigate(n: number) {
    setPage(n);
    select("");
  }
  return (
    <div className="grid items-start gap-5 md:grid-cols-[19rem_minmax(0,1fr)]">
      <section className="bg-card overflow-hidden rounded-xl border text-sm">
        <div className="flex gap-2 p-3">
          <select
            aria-label="Filter held email"
            className={field}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              navigate(1);
            }}
          >
            <option value="AWAITING_REVIEW,REVIEWED">Unresolved</option>
            <option value="AWAITING_REVIEW">Awaiting review</option>
            <option value="REVIEWED">Reviewed</option>
            <option value="CONVERTED">Converted</option>
            <option value="REJECTED">Rejected</option>
          </select>
          <Button
            variant="outline"
            onClick={() => {
              void list.refetch();
              if (id) void detail.refetch();
            }}
          >
            Refresh
          </Button>
        </div>
        {list.error ? (
          <p className="p-4" role="alert">
            {list.error.message}
          </p>
        ) : list.data ? (
          <>
            {list.data.items.length === 0 && <p className="p-4">No messages on this page.</p>}
            {list.data.items.map((m) => (
              <button
                key={m.id}
                aria-pressed={id === m.id}
                className="hover:bg-muted aria-pressed:bg-accent block w-full border-t p-4 text-left"
                onClick={() => select(m.id)}
              >
                <span className="flex items-center gap-2 font-semibold">
                  <span className="truncate">{m.subject || "(No subject)"}</span>
                  {m.attachmentCount > 0 && (
                    <span className="text-primary ml-auto inline-flex shrink-0 items-center gap-1 text-xs">
                      <Paperclip aria-hidden size={14} />
                      {m.attachmentCount === 1
                        ? "1 attachment"
                        : m.attachmentCount + " attachments"}
                    </span>
                  )}
                </span>
                <span className="block truncate">{m.fromAddress}</span>
                <span className="text-muted-foreground text-xs">
                  {formatDateTime(m.receivedAt)} · {label(m.classification ?? m.status)}
                </span>
              </button>
            ))}
            <div className="flex items-center justify-between border-t p-3">
              <Button
                size="sm"
                variant="outline"
                disabled={page === 1}
                onClick={() => navigate(page - 1)}
              >
                Previous
              </Button>
              <span>{list.data.total} total</span>
              <Button
                size="sm"
                variant="outline"
                disabled={page >= list.data.totalPages}
                onClick={() => navigate(page + 1)}
              >
                Next
              </Button>
            </div>
          </>
        ) : (
          <p className="p-4">Loading email…</p>
        )}
      </section>
      <section className="bg-card space-y-5 rounded-xl border p-5 text-sm [overflow-wrap:anywhere]">
        {!id ? (
          <p className="text-muted-foreground">
            Select a message to review its contents and history.
          </p>
        ) : detail.error ? (
          <p role="alert">{detail.error.message}</p>
        ) : detail.data ? (
          <Review key={id} message={detail.data.message} />
        ) : (
          <p>Loading message…</p>
        )}
      </section>
    </div>
  );
}

function Review({ message: m }: { message: Message }) {
  return (
    <>
      <header className="space-y-1">
        <p className="text-muted-foreground font-medium capitalize">
          {label(m.status)} · {label(m.reason)}{" "}
          {m.classification && " · " + label(m.classification)}
        </p>
        <h2 className="text-xl font-semibold">{m.subject || "(No subject)"}</h2>
        <p>
          From{" "}
          <bdi>
            {m.fromName} &lt;{m.fromAddress}&gt;
          </bdi>
        </p>
        <p>
          To {m.to.join(", ")} {m.cc.length > 0 && " · CC " + m.cc.join(", ")}
        </p>
        <p className="text-muted-foreground">
          {formatDateTime(m.receivedAt)} · SPF {m.senderAuth.spf} · DKIM {m.senderAuth.dkim}
        </p>
      </header>
      <div
        className="bg-muted max-h-80 overflow-auto rounded-lg p-4 whitespace-pre-wrap"
        dir="auto"
      >
        {m.body || "(Empty message)"}
      </div>
      <EmailAttachments files={m.attachments} source="held" messageId={m.id} />
      {(m.status === "AWAITING_REVIEW" || m.status === "REVIEWED") && (
        <HeldAiReviewPanel key={m.id} id={m.id} />
      )}
      {m.history.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium">
            Review history ({m.history.length})
          </summary>
          {m.history.map((h) => (
            <p key={h.id} className="mt-2">
              {formatDateTime(h.createdAt)} · {label(h.action)}{" "}
              {h.classification && label(h.classification)} {h.note && " — " + h.note}
            </p>
          ))}
        </details>
      )}
      {m.linkedConversationId && (
        <Link className="underline" href={inboxHref({ c: m.linkedConversationId })}>
          Open conversation
        </Link>
      )}
      {(m.status === "AWAITING_REVIEW" || m.status === "REVIEWED") && (
        <Actions key={m.history[0]?.id ?? m.id} message={m} />
      )}
    </>
  );
}

function Actions({ message: m }: { message: Message }) {
  const client = useQueryClient();
  const [note, setNote] = useState("");
  const [mode, setMode] = useState("");
  const [target, setTarget] = useState("");
  const [classification, setClassification] = useState("");
  const save = useMutation({
    mutationFn: ({ kind, body }: Action) =>
      fetchJson<{ message: Message }>(base + "/" + m.id + "/" + kind, {
        method: "POST",
        body: { ...body, note: note.trim() || undefined },
      }),
    onSuccess: (result) => {
      client.setQueryData([...key, m.id], result);
      setMode("");
      setNote("");
      setClassification("");
      setTarget("");
    },
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });
  function submit() {
    if (
      mode === "classify" &&
      (classification === "LEGITIMATE" || classification === "OTHER" || classification === "SPAM")
    )
      save.mutate({ kind: "classify", body: { classification } });
    if (mode === "reject") save.mutate({ kind: "reject", body: {} });
    if (mode === "new_customer") save.mutate({ kind: "convert", body: { mode } });
    if (mode === "existing_customer" && target)
      save.mutate({ kind: "convert", body: { mode, customerId: target } });
    if (mode === "existing_conversation" && target)
      save.mutate({ kind: "convert", body: { mode, conversationId: target } });
  }
  return (
    <fieldset disabled={save.isPending} className="min-w-0 space-y-3 border-t pt-4">
      <label className="block font-medium">
        Review action
        <select
          className={field}
          value={mode}
          onChange={(e) => {
            setMode(e.target.value);
            setTarget("");
            save.reset();
          }}
        >
          <option value="">Choose an action</option>
          <option value="classify">Classify and keep for review</option>
          {m.classification !== "SPAM" && (
            <>
              <option value="new_customer">Create customer and conversation</option>
              <option value="existing_customer">Start conversation for existing customer</option>
              <option value="existing_conversation">Add to existing email conversation</option>
            </>
          )}
          <option value="reject">Reject message</option>
        </select>
      </label>
      {mode === "classify" && (
        <select
          aria-label="Classification"
          className={field}
          value={classification}
          onChange={(e) => setClassification(e.target.value)}
        >
          <option value="">Choose a classification</option>
          <option value="LEGITIMATE">Legitimate</option>
          <option value="SPAM">Spam</option>
          <option value="OTHER">Other</option>
        </select>
      )}
      {mode.startsWith("existing_") && (
        <Targets
          key={mode}
          customer={mode === "existing_customer"}
          target={target}
          choose={setTarget}
        />
      )}
      {mode && (
        <>
          <Input
            aria-label="Review note"
            placeholder="Optional internal review note"
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          {mode === "reject" ? (
            <p>Rejection is permanent. This message will stay out of the inbox.</p>
          ) : (
            mode !== "classify" && (
              <p>
                Verify the sender independently. This permanently adds the message from{" "}
                <bdi>{m.fromAddress}</bdi> to{" "}
                {mode === "new_customer"
                  ? "a new customer record and conversation"
                  : "the selected record"}
                .
              </p>
            )
          )}
          <Button
            variant={mode === "reject" ? "destructive" : "default"}
            disabled={
              save.isPending ||
              (mode === "classify" && !classification) ||
              (mode.startsWith("existing_") && !target)
            }
            onClick={submit}
          >
            {save.isPending
              ? "Saving…"
              : mode === "classify"
                ? "Save classification"
                : mode === "reject"
                  ? "Confirm rejection"
                  : "Confirm and add to inbox"}
          </Button>
        </>
      )}
      {save.error && (
        <p role="alert" className="text-destructive">
          {save.error.message}
        </p>
      )}
    </fieldset>
  );
}

function Targets({
  customer,
  target,
  choose,
}: {
  customer: boolean;
  target: string;
  choose: (id: string) => void;
}) {
  const [q, search] = useState("");
  const results = useQuery({
    queryKey: [...key, "targets", customer, q],
    queryFn: async ({ signal }) => {
      const params = "?pageSize=20&q=" + encodeURIComponent(q);
      if (customer) {
        const page = await fetchJson<CustomerListResponse>("/api/customers" + params, { signal });
        return page.items.map((c) => ({
          id: c.id,
          title: [c.firstName, c.lastName, c.email, c.company].filter(Boolean).join(" "),
        }));
      }
      const page = await fetchJson<Serialized<Page<ConversationDto>>>(
        "/api/conversations" + params + "&channel=EMAIL",
        { signal },
      );
      return page.items.map((c) => ({
        id: c.id,
        title: [c.subject, c.customer.name, c.customer.email, formatDateTime(c.lastMessageAt)]
          .filter(Boolean)
          .join(" · "),
      }));
    },
  });
  return (
    <>
      <Input
        aria-label="Find a record"
        placeholder="Search by name or email"
        maxLength={100}
        value={q}
        onChange={(e) => {
          choose("");
          search(e.target.value);
        }}
      />
      {results.error ? (
        <p role="alert">{results.error.message}</p>
      ) : results.data ? (
        <select
          aria-label="Destination"
          className={field}
          value={target}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">{results.data.length ? "Select a record" : "No matches"}</option>
          {results.data.map((r) => (
            <option key={r.id} value={r.id}>
              {r.title}
            </option>
          ))}
        </select>
      ) : (
        <p>Searching…</p>
      )}
    </>
  );
}
