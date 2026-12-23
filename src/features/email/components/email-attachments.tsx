"use client";

import { Download, ExternalLink, Eye, FileImage, FileText, Paperclip } from "lucide-react";
import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { AttachmentInfo } from "@/server/email/inbound-content";
import { attachmentIssue, type AttachmentSource } from "../attachment-policy";

function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}

function FileRow({ file, url }: { file: AttachmentInfo; url: string }) {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const issue = attachmentIssue(file);
  const pdf = file.contentType === "application/pdf";
  const Icon = pdf ? FileText : FileImage;
  const details = file.contentType + (file.size > 0 ? " · " + formatSize(file.size) : "");
  return (
    <li className="flex flex-wrap items-center gap-2 py-2">
      <Icon aria-hidden className="text-muted-foreground size-5 shrink-0" />
      <div className="min-w-0 flex-1 basis-32 [overflow-wrap:anywhere]">
        <bdi className="font-medium">{file.filename}</bdi>
        <p className="text-muted-foreground text-xs">{details}</p>
        {issue && <p className="text-muted-foreground mt-1 text-xs">{issue}</p>}
      </div>
      {!issue && (
        <div className="flex flex-wrap items-center gap-1">
          {pdf ? (
            <a
              className={buttonVariants({ variant: "outline", size: "sm" })}
              href={url + "?preview=1"}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={"Open PDF " + file.filename + " in new tab"}
            >
              <ExternalLink />
              Open PDF
            </a>
          ) : (
            <Dialog
              onOpenChange={(open) => {
                if (open) setState("loading");
              }}
            >
              <DialogTrigger
                render={
                  <Button size="sm" variant="outline" aria-label={"Preview " + file.filename} />
                }
              >
                <Eye />
                Preview
              </DialogTrigger>
              <DialogContent className="max-h-[90dvh] overflow-auto sm:max-w-3xl">
                <DialogTitle className="pr-8 [overflow-wrap:anywhere]">
                  <bdi>{file.filename}</bdi>
                </DialogTitle>
                <DialogDescription>{details}</DialogDescription>
                {state === "loading" && <p role="status">Loading image…</p>}
                {state === "error" ? (
                  <p role="alert">Image unavailable. Close this preview and try again.</p>
                ) : (
                  // Use the staff session directly. The Next image optimizer cannot forward these cookies.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    className="mx-auto max-h-[64dvh] max-w-full rounded-md object-contain"
                    alt={file.filename}
                    src={url + "?preview=1"}
                    onLoad={() => setState("ready")}
                    onError={() => setState("error")}
                  />
                )}
              </DialogContent>
            </Dialog>
          )}
          <a
            className={buttonVariants({ variant: "ghost", size: "sm" })}
            href={url}
            download
            aria-label={"Download " + file.filename}
          >
            <Download />
            Download
          </a>
        </div>
      )}
    </li>
  );
}

export function EmailAttachments({
  files,
  source,
  messageId,
}: {
  files: AttachmentInfo[];
  source: AttachmentSource;
  messageId: string;
}) {
  if (!files.length) return null;
  return (
    <section aria-label="Attachments" className="bg-background/70 rounded-lg border p-3 text-sm">
      <h3 className="flex items-center gap-2 font-medium">
        <Paperclip aria-hidden size={16} />
        Attachments ({files.length})
      </h3>
      <ul className="divide-y">
        {files.map((file, index) => (
          <FileRow
            key={messageId + ":" + index}
            file={file}
            url={"/api/email-attachments/" + source + "/" + messageId + "/" + index}
          />
        ))}
      </ul>
    </section>
  );
}
