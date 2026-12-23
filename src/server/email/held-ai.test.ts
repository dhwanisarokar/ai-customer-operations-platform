import { beforeEach, expect, it, vi } from "vitest";
import { analyzeHeldEmail } from "./held-ai";
import type { OrganizationContext } from "@/server/auth/context";

const mocks = vi.hoisted(() => ({ read: vi.fn(), generate: vi.fn(), limit: vi.fn() }));
vi.mock("./held-review", () => ({ getHeldMessage: mocks.read }));
vi.mock("@/server/ai/client", () => ({
  getAiProvider: () => ({ generateResponse: mocks.generate }),
}));
vi.mock("@/server/rate-limit", () => ({ enforceRateLimit: mocks.limit }));
const ctx = { organization: { id: "org-a" }, user: { id: "u1" } } as OrganizationContext;
const review = {
  summary: "The sender asks for a delivery update.",
  category: "ORDER",
  classification: "LEGITIMATE",
  reason: "A support request.",
  nextStep: "Verify sender and order.",
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.read.mockResolvedValue({
    subject: "Order",
    body: "Where is it?",
    fromAddress: "private@example.test",
    senderAuth: { spf: "none", dkim: "none" },
    attachments: [{ filename: "private.pdf", contentType: "application/pdf", size: 5 }],
  });
  mocks.generate.mockResolvedValue({ text: JSON.stringify(review) });
});
it("uses the authorized held message and limits generation without forwarding sender or filenames", async () => {
  expect(await analyzeHeldEmail(ctx, "held-id")).toEqual(review);
  expect(mocks.read).toHaveBeenCalledWith(ctx, "held-id");
  expect(mocks.limit).toHaveBeenCalledWith("held-ai:org-a:u1", { limit: 5, windowSeconds: 60 });
  const request = mocks.generate.mock.calls[0][0];
  expect(request.prompt).toContain("Where is it?");
  expect(request.prompt).not.toContain("private");
  expect(request.responseJsonSchema).toBeDefined();
});
it("does not call the provider when access or rate limiting fails", async () => {
  mocks.read.mockRejectedValueOnce(Error("denied"));
  await expect(analyzeHeldEmail(ctx, "foreign")).rejects.toThrow("denied");
  expect(mocks.generate).not.toHaveBeenCalled();
  mocks.limit.mockRejectedValueOnce(Error("limited"));
  await expect(analyzeHeldEmail(ctx, "held-id")).rejects.toThrow("limited");
  expect(mocks.generate).not.toHaveBeenCalled();
});
it.each(["not JSON", JSON.stringify({ ...review, classification: "VERIFIED" })])(
  "rejects invalid model output",
  async (text) => {
    mocks.generate.mockResolvedValueOnce({ text });
    await expect(analyzeHeldEmail(ctx, "held-id")).rejects.toMatchObject({
      code: "ai_invalid_response",
    });
  },
);
