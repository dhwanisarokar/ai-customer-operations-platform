import { z } from "zod";
import { requireOrganizationContext } from "@/server/auth/context";
import { getEmailAttachment } from "@/server/email/attachments";
import { ForbiddenError } from "@/server/errors";
import { apiHandler } from "@/server/http/handler";

const schema = z.object({
  source: z.enum(["held", "message"]),
  id: z.uuid(),
  index: z.string().regex(/^(?:[0-9]|[1-4][0-9])$/),
});

export const GET = apiHandler<{ source: string; id: string; index: string }>(
  async (request, { params }) => {
    const ctx = await requireOrganizationContext();
    const site = request.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") throw new ForbiddenError();
    const { source, id, index } = schema.parse(await params);
    const { file, bytes } = await getEmailAttachment(ctx, source, id, Number(index));
    const inline = new URL(request.url).searchParams.get("preview") === "1";
    const ext =
      file.contentType === "application/pdf"
        ? "pdf"
        : file.contentType === "image/png"
          ? "png"
          : "jpg";
    const stem =
      file.filename
        .replace(/\.[^.]*$/, "")
        .replace(/[^a-zA-Z0-9 _-]/g, "_")
        .trim()
        .slice(0, 100) || "attachment";
    return new Response(bytes, {
      headers: {
        "Content-Type": file.contentType,
        "Content-Length": String(bytes.length),
        "Content-Disposition":
          (inline ? "inline" : "attachment") + '; filename="' + stem + "." + ext + '"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  },
);
