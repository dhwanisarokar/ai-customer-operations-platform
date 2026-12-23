"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Archive, ArrowUpToLine, FilePenLine, LoaderCircle, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  useArchiveKnowledgeDocument,
  useDeleteKnowledgeDocument,
  usePublishKnowledgeDocument,
  useUnpublishKnowledgeDocument,
} from "../hooks/mutations";

type Status = "DRAFT" | "PUBLISHED" | "ARCHIVED";

/**
 * Lifecycle buttons. None is optimistic: publishing runs the embedding model, so the button shows a
 * pending state ("Indexing and publishing...") and the document's status changes only when the
 * server confirms. Rules are enforced by the API; this only offers sensible actions.
 */
export function KnowledgeActions({
  documentId,
  title,
  status,
}: {
  documentId: string;
  title: string;
  status: Status;
}) {
  const router = useRouter();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const publish = usePublishKnowledgeDocument(documentId);
  const unpublish = useUnpublishKnowledgeDocument(documentId);
  const archive = useArchiveKnowledgeDocument(documentId);
  const remove = useDeleteKnowledgeDocument(documentId);

  const busy = publish.isPending || unpublish.isPending || archive.isPending || remove.isPending;
  const error = publish.error ?? unpublish.error ?? archive.error ?? remove.error;

  function clearErrors() {
    publish.reset();
    unpublish.reset();
    archive.reset();
    remove.reset();
  }

  async function onDelete() {
    clearErrors();
    try {
      await remove.mutateAsync();
      setConfirmDelete(false);
      router.push("/dashboard/knowledge");
    } catch {
      setConfirmDelete(false); // the error is shown below
    }
  }

  return (
    <div className="flex w-full flex-col gap-2 sm:w-auto sm:items-end">
      <div className="flex flex-wrap items-center gap-2">
        {status === "DRAFT" ? (
          <Button
            onClick={() => {
              clearErrors();
              publish.mutate();
            }}
            disabled={busy}
          >
            {publish.isPending ? (
              <LoaderCircle aria-hidden className="animate-spin" />
            ) : (
              <ArrowUpToLine aria-hidden />
            )}
            {publish.isPending ? "Indexing and publishing..." : "Publish"}
          </Button>
        ) : null}
        {status === "PUBLISHED" ? (
          <Button
            variant="outline"
            onClick={() => {
              clearErrors();
              unpublish.mutate();
            }}
            disabled={busy}
          >
            {unpublish.isPending ? (
              <LoaderCircle aria-hidden className="animate-spin" />
            ) : (
              <FilePenLine aria-hidden />
            )}
            {unpublish.isPending ? "Unpublishing..." : "Unpublish"}
          </Button>
        ) : null}
        {status === "ARCHIVED" ? (
          <Button
            variant="outline"
            onClick={() => {
              clearErrors();
              unpublish.mutate();
            }}
            disabled={busy}
          >
            {unpublish.isPending ? (
              <LoaderCircle aria-hidden className="animate-spin" />
            ) : (
              <RotateCcw aria-hidden />
            )}
            {unpublish.isPending ? "Restoring..." : "Restore as draft"}
          </Button>
        ) : null}
        {status !== "ARCHIVED" ? (
          <Button
            variant="ghost"
            onClick={() => {
              clearErrors();
              archive.mutate();
            }}
            disabled={busy}
          >
            <Archive aria-hidden />
            {archive.isPending ? "Archiving..." : "Archive"}
          </Button>
        ) : null}

        <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
          <DialogTrigger
            render={<Button variant="ghost" className="text-destructive" disabled={busy} />}
          >
            <Trash2 aria-hidden />
            Delete
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete {title}?</DialogTitle>
              <DialogDescription>
                This permanently deletes the document and its search index. The AI will no longer
                use it. Archive it instead if you may want it back.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button variant="destructive" onClick={onDelete} disabled={busy}>
                {remove.isPending ? "Deleting..." : "Delete document"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
      {busy && (
        <p role="status" className="text-muted-foreground text-sm">
          {publish.isPending
            ? "Preparing this article for AI search…"
            : remove.isPending
              ? "Deleting document…"
              : "Updating document…"}
        </p>
      )}
      {error ? (
        <p role="alert" className="text-destructive text-right text-sm">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}
