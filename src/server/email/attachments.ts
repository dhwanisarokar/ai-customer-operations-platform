import { z } from "zod";
import { attachmentIssue, type AttachmentSource } from "@/features/email/attachment-policy";
import { getServerEnv } from "@/lib/env";
import type { OrganizationContext } from "@/server/auth/context";
import { AppError, NotFoundError } from "@/server/errors";
import { enforceRateLimit } from "@/server/rate-limit";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { attachmentsOf, cleanAttachments, type AttachmentInfo } from "./inbound-content";
import { readBounded } from "./resend-fetch";

const listing = z.object({
  has_more: z.literal(false).optional(),
  data: z
    .array(
      z.object({
        id: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
        filename: z.string().nullable(),
        size: z.number().int().nonnegative(),
        content_type: z.string(),
        download_url: z.string(),
        expires_at: z.string(),
      }),
    )
    .max(100),
});

const unavailable = () =>
  new AppError(502, "file_unavailable", "The file is unavailable. Try again later.");
const invalid = () =>
  new AppError(415, "invalid_file", "The file does not match its recorded details.");

function verifyBytes(data: Buffer, type: string) {
  if (type === "image/png")
    return data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  if (type === "image/jpeg") return data[0] === 255 && data[1] === 216 && data[2] === 255;
  return (
    type === "application/pdf" &&
    data.subarray(0, 5).toString("latin1") === "%PDF-" &&
    data.subarray(-1024).includes("%%EOF")
  );
}

async function readFile(response: Response, file: AttachmentInfo) {
  if (!response.ok || !response.body) throw unavailable();
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) !== file.size) {
    await response.body.cancel();
    throw invalid();
  }
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(file.size);
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.byteLength > bytes.length) {
      await reader.cancel();
      throw invalid();
    }
    bytes.set(value, offset);
    offset += value.byteLength;
  }
  if (offset !== file.size || !verifyBytes(bytes, file.contentType)) throw invalid();
  return bytes;
}

// Never follow URLs supplied by a sender. Ask Resend for a fresh URL only after
// authorization. The API credential is sent to the metadata endpoint alone.
async function retrieve(ref: string, file: AttachmentInfo, key: string) {
  const options = {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  } as const;
  const response = await fetch("https://api.resend.com/emails/receiving/" + ref + "/attachments", {
    ...options,
    headers: { Authorization: "Bearer " + key },
  });
  if (!response.ok) throw unavailable();
  const raw = await readBounded(response, 512 * 1024);
  if (!raw) throw unavailable();
  const { data } = listing.parse(JSON.parse(raw));
  const matches = data.filter((item) => {
    const [meta] = cleanAttachments([
      { filename: item.filename ?? "", contentType: item.content_type, size: item.size },
    ]);
    return (
      meta.filename === file.filename &&
      meta.contentType === file.contentType &&
      meta.size === file.size
    );
  });
  // Older records have no provider attachment id. Never pick between ambiguous files.
  if (matches.length !== 1) throw unavailable();
  const item = matches[0];
  const url = new URL(item.download_url);
  if (
    url.origin !== "https://cdn.resend.app" ||
    url.username ||
    url.password ||
    url.hash ||
    !url.pathname.endsWith("/" + ref + "/attachments/" + item.id) ||
    !(Date.parse(item.expires_at) > Date.now())
  )
    throw unavailable();
  return readFile(await fetch(url, options), file);
}

export async function getEmailAttachment(
  ctx: OrganizationContext,
  source: AttachmentSource,
  id: string,
  index: number,
) {
  ctx.require(source === "held" ? "manage_email" : "view_conversations");
  const org = ctx.organization.id;
  const row = await emailInboundRepository.attachmentSource(org, source, id);
  const ref = /^resend:([A-Za-z0-9_-]{1,256})$/.exec(row?.providerMessageId ?? "")?.[1];
  const file = attachmentsOf(row?.attachments)[index];
  if (!ref || !file) throw new NotFoundError("Attachment not found");
  const issue = attachmentIssue(file);
  if (issue) throw new AppError(415, "unsupported_attachment", issue);
  const key = getServerEnv().RESEND_ATTACHMENT_API_KEY;
  if (!key) throw new AppError(503, "attachments_disabled", "Attachment access is not configured.");
  await enforceRateLimit("email-file:" + org + ":" + ctx.user.id, { limit: 30, windowSeconds: 60 });
  try {
    const bytes = await retrieve(ref, file, key);
    return { bytes, file };
  } catch (error) {
    // Transport errors can contain the signed URL. Keep them out of logs and responses.
    if (error instanceof AppError) throw error;
    throw unavailable();
  }
}
