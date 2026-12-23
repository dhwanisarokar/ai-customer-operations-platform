"use client";

import { useState } from "react";
import { FilePenLine } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatDateTime } from "@/lib/format";
import type { KnowledgeDocumentResponse } from "../api/types";
import { useKnowledgeDocument } from "../hooks/queries";
import { KnowledgeActions } from "./knowledge-actions";
import { KnowledgeDocumentForm } from "./knowledge-document-form";
import { KnowledgeStatusBadge } from "./knowledge-status-badge";

type Props = {
  documentId: string;
  initial: KnowledgeDocumentResponse;
  /** UI hints computed by the server; the API enforces every permission regardless. */
  can: { editDraft: boolean; manage: boolean };
};

/**
 * One knowledge document. The status shown is always the server's: publishing calls the embedding
 * model, so nothing here pretends a document is published until the server says so.
 */
export function KnowledgeDocumentView({ documentId, initial, can }: Props) {
  const [editing, setEditing] = useState(false);
  const query = useKnowledgeDocument(documentId, { initialData: initial });
  const document = query.data?.document;

  if (!document) {
    return (
      <div className="flex flex-col gap-3" role="alert">
        <Alert variant="destructive">
          <AlertDescription>
            {query.error?.message ?? "Unable to load this document."}
          </AlertDescription>
        </Alert>
        <Button variant="outline" className="self-start" onClick={() => query.refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  // Drafts can be edited by members; anything that is or was live needs publish rights.
  const canEdit = document.status === "DRAFT" ? can.editDraft : can.manage;

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-start justify-between gap-5">
        <div className="flex min-w-0 flex-1 basis-64 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight break-words">{document.title}</h1>
            <KnowledgeStatusBadge status={document.status} />
          </div>
          <p className="text-muted-foreground text-sm">
            Updated {formatDateTime(document.updatedAt)} by{" "}
            {document.updatedBy?.name ?? document.updatedBy?.email ?? "a former member"}
            {document.status === "PUBLISHED"
              ? ` · ${document.chunkCount} indexed passage${document.chunkCount === 1 ? "" : "s"}`
              : ""}
          </p>
        </div>
        {can.manage ? (
          <KnowledgeActions
            documentId={document.id}
            title={document.title}
            status={document.status}
          />
        ) : null}
      </header>

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_14rem]">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-3">
            <CardTitle>{editing && canEdit ? "Article editor" : "Article"}</CardTitle>
            {canEdit && !editing && (
              <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
                <FilePenLine aria-hidden />
                Edit article
              </Button>
            )}
          </CardHeader>
          <CardContent>
            {canEdit && editing ? (
              <KnowledgeDocumentForm
                // Remount when the server version changes so the form shows the saved values.
                key={document.contentVersion + document.updatedAt}
                mode="edit"
                documentId={document.id}
                live={document.status === "PUBLISHED"}
                onSaved={() => setEditing(false)}
                onCancel={() => setEditing(false)}
                initialValues={{
                  title: document.title,
                  description: document.description ?? "",
                  content: document.content,
                }}
              />
            ) : (
              <div className="flex flex-col gap-3">
                {document.description ? (
                  <p className="text-muted-foreground text-sm">{document.description}</p>
                ) : null}
                <p className="text-sm leading-7 break-words whitespace-pre-wrap">
                  {document.content}
                </p>
              </div>
            )}
          </CardContent>
        </Card>
        <aside className="space-y-4" aria-label="Article information">
          <Card size="sm">
            <CardHeader>
              <CardTitle>AI availability</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <KnowledgeStatusBadge status={document.status} />
              <p className="text-muted-foreground">
                {document.status === "PUBLISHED"
                  ? "Available to AI search and suggested replies."
                  : document.status === "ARCHIVED"
                    ? "Archived. Restore as a draft to edit and publish again."
                    : "Publish this draft to make it available to AI search."}
              </p>
              {document.status === "PUBLISHED" && <p>{document.chunkCount} indexed passages</p>}
            </CardContent>
          </Card>
          <Card size="sm">
            <CardHeader>
              <CardTitle>Article details</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="space-y-3 text-sm">
                <div>
                  <dt className="text-muted-foreground">Last updated</dt>
                  <dd>{formatDateTime(document.updatedAt)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Content version</dt>
                  <dd>{document.contentVersion}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Characters</dt>
                  <dd>{document.content.length.toLocaleString()}</dd>
                </div>
              </dl>
            </CardContent>
          </Card>
        </aside>
      </div>
    </div>
  );
}
