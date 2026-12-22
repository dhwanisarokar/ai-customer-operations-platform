import { Paperclip } from "lucide-react";
import type { AttachmentInfo } from "@/server/email/inbound-content";

function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}

export function EmailAttachments({ files }: { files: AttachmentInfo[] }) {
  if (!files.length) return null;
  return (
    <section
      aria-label="Attachments"
      className="bg-background/70 space-y-2 rounded-lg border p-3 text-sm"
    >
      <h3 className="flex items-center gap-2 font-medium">
        <Paperclip aria-hidden size={16} />
        Attachments ({files.length})
      </h3>
      <ul className="space-y-2">
        {files.map((file, i) => (
          <li key={i} className="[overflow-wrap:anywhere]">
            <bdi className="font-medium">{file.filename}</bdi>
            <p className="text-muted-foreground text-xs">
              {file.contentType}
              {file.size > 0 && " · " + formatSize(file.size)}
            </p>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground text-xs">
        Only file details were saved. Open the original email to view the file.
      </p>
    </section>
  );
}
