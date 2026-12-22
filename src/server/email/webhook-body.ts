export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

/**
 * Reads a request body but gives up as soon as it exceeds `maxBytes`, WITHOUT buffering the rest: an
 * unauthenticated caller can send a chunked body with no (or a false) Content-Length, so the limit has to be
 * enforced on the bytes actually read. Returns null when the body is too large.
 */
export async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
