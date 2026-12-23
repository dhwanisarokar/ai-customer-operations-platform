export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export type AttachmentSource = "held" | "message";

export function attachmentIssue(file: { contentType: string; size: number }) {
  if (!["image/png", "image/jpeg", "application/pdf"].includes(file.contentType)) {
    return "Only PNG, JPEG and PDF files are supported.";
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0) return "File size unavailable.";
  if (file.size > MAX_ATTACHMENT_BYTES) return "This file exceeds the 4 MiB limit.";
  return null;
}
