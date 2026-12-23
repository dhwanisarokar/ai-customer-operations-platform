import { expect, it, vi } from "vitest";
import { fetchReviewRecord } from "./resend-review";
import { API_KEY } from "../../../tests/helpers/resend-mock";

const sample = {
  id: "received_test",
  received_for: ["support@example.test"],
  from: "visitor@sender.test",
  to: ["spoofed@other.test"],
  text: "Need help",
  created_at: "2026-12-01T00:00:00Z",
  attachments: [
    {
      filename: "ticket.pdf",
      content_type: "application/pdf",
      size: 1200,
      download_url: "https://private.invalid",
    },
  ],
};

function read(overrides: Record<string, unknown>) {
  return fetchReviewRecord(sample.id, API_KEY, async () =>
    Response.json({ ...sample, ...overrides }),
  );
}

it("uses only the authenticated fetch, keeps the envelope separate and discards file URLs", async () => {
  const request = vi.fn(async () => Response.json(sample));
  const result = await fetchReviewRecord(sample.id, API_KEY, request);
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "https://api.resend.com/emails/receiving/received_test?html_format=cid",
    expect.objectContaining({ method: "GET", redirect: "manual" }),
  );
  expect(result).toMatchObject({
    recipient: "support@example.test",
    body: "Need help",
    providerMessageId: "resend:received_test",
    spf: "none",
    dkim: "none",
    attachments: [{ filename: "ticket.pdf", size: 1200 }],
  });
  expect(JSON.stringify(result)).not.toContain("private.invalid");
});

it.each([
  [{ id: "other" }, "fetch_malformed"],
  [{ received_for: [] }, "fetch_unroutable"],
  [{ received_for: ["support@example.test", "other@else.test"] }, "ambiguous_recipient"],
  [{ from: "service@example.test" }, "loop"],
  [{ headers: { "auto-submitted": "auto-replied" } }, "automated"],
] as const)("does not hold unsafe or misrouted mail (%s)", async (input, ignore) => {
  expect(await read(input)).toEqual({ ignore });
});

it("leaves retryable provider errors pending", async () => {
  await expect(
    fetchReviewRecord(sample.id, API_KEY, async () => new Response(null, { status: 429 })),
  ).rejects.toThrow("unavailable");
});
