import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/email-attachments/[source]/[id]/[index]/route";
import { ForbiddenError, UnauthorizedError } from "@/server/errors";

const mocks = vi.hoisted(() => ({
  held: vi.fn(),
  message: vi.fn(),
  require: vi.fn(),
  auth: vi.fn(),
  limit: vi.fn(),
}));
vi.mock("@/db/client", () => ({
  getDb: () => ({
    emailHeldMessage: { findFirst: mocks.held },
    emailMessage: { findFirst: mocks.message },
  }),
}));
vi.mock("@/server/auth/context", () => ({ requireOrganizationContext: mocks.auth }));
vi.mock("@/lib/env", () => ({ getServerEnv: () => ({ RESEND_ATTACHMENT_API_KEY: "test-key" }) }));
vi.mock("@/server/rate-limit", () => ({ enforceRateLimit: mocks.limit }));

const id = "ce6614f6-dd5c-4420-a0eb-67dbeae675c6";
const png = Buffer.from("89504e470d0a1a0a", "hex");
const file = { filename: "example.png", contentType: "image/png", size: png.length };
const row = { providerMessageId: "resend:abc", attachments: [file] };
const item = {
  id: "file1",
  filename: file.filename,
  content_type: file.contentType,
  size: file.size,
  download_url: "https://cdn.resend.app/receiving/abc/attachments/file1?signature=private",
  expires_at: "2099-01-01T00:00:00Z",
};
const network = vi.fn();
function request(source = "held", index = "0", preview = false, site = "same-origin") {
  return GET(
    new Request("https://app.test/file" + (preview ? "?preview=1" : ""), {
      headers: { "sec-fetch-site": site },
    }),
    { params: Promise.resolve({ source, id, index }) },
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({
    organization: { id: "org-A" },
    user: { id: "agent" },
    require: mocks.require,
  });
  mocks.held.mockResolvedValue(row);
  mocks.message.mockResolvedValue(row);
  vi.stubGlobal("fetch", network);
});
afterEach(() => vi.unstubAllGlobals());

it("scopes the lookup to the active organization and never forwards credentials to the CDN", async () => {
  network
    .mockResolvedValueOnce(Response.json({ data: [item] }))
    .mockResolvedValueOnce(new Response(png));
  const res = await request();
  expect(res.status).toBe(200);
  expect(mocks.require).toHaveBeenCalledWith("manage_email");
  expect(mocks.held).toHaveBeenCalledWith(
    expect.objectContaining({ where: { organizationId: "org-A", id } }),
  );
  expect(network).toHaveBeenNthCalledWith(
    1,
    "https://api.resend.com/emails/receiving/abc/attachments",
    expect.objectContaining({ headers: { Authorization: "Bearer test-key" }, redirect: "error" }),
  );
  expect(network.mock.calls[1][1].headers).toBeUndefined();
  expect(network.mock.calls[1][1].redirect).toBe("error");
  expect(res.headers.get("content-disposition")).toBe('attachment; filename="example.png"');
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
});

it("previews only an inbound message in the staff member's organization", async () => {
  const bytes = Buffer.from("%PDF-1.4\n%%EOF");
  const meta = { filename: "invoice.pdf", contentType: "application/pdf", size: bytes.length };
  mocks.message.mockResolvedValue({ ...row, attachments: [meta] });
  network
    .mockResolvedValueOnce(
      Response.json({
        data: [
          { ...item, filename: meta.filename, content_type: meta.contentType, size: meta.size },
        ],
      }),
    )
    .mockResolvedValueOnce(new Response(bytes));
  const res = await request("message", "0", true);
  expect(res.headers.get("content-disposition")).toBe('inline; filename="invoice.pdf"');
  expect(mocks.require).toHaveBeenCalledWith("view_conversations");
  expect(mocks.message).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { organizationId: "org-A", messageId: id, direction: "INBOUND" },
    }),
  );
});

it("refuses signed-out, forbidden, foreign, missing, cross-site and malformed requests before fetching", async () => {
  mocks.auth.mockRejectedValueOnce(new UnauthorizedError());
  expect((await request()).status).toBe(401);
  mocks.require.mockImplementationOnce(() => {
    throw new ForbiddenError();
  });
  expect((await request()).status).toBe(403);
  mocks.held.mockResolvedValueOnce(null);
  expect((await request()).status).toBe(404);
  expect((await request("held", "1")).status).toBe(404);
  expect((await request("held", "0", false, "cross-site")).status).toBe(403);
  expect((await request("held", "-1")).status).toBe(400);
  expect(network).not.toHaveBeenCalled();
});

it.each([{ size: 4194305 }, { size: 0 }, { contentType: "image/svg+xml" }])(
  "blocks unsupported metadata %j",
  async (change) => {
    mocks.held.mockResolvedValue({ ...row, attachments: [{ ...file, ...change }] });
    expect((await request()).status).toBe(415);
    expect(network).not.toHaveBeenCalled();
  },
);

it.each([
  [{ ...item, download_url: "https://cdn.resend.app.invalid/abc/attachments/file1" }],
  [{ ...item, download_url: "https://cdn.resend.app/other/attachments/file1" }],
  [{ ...item, expires_at: "2001-01-01T00:00:00Z" }],
  [{ ...item, size: 900 }],
  [item, item],
])("refuses ambiguous, mismatched, expired or untrusted download targets", async (...data) => {
  network.mockResolvedValueOnce(Response.json({ data }));
  expect((await request()).status).toBe(502);
  expect(network).toHaveBeenCalledTimes(1);
});

it.each([Buffer.alloc(8), png.subarray(1), Buffer.concat([png, png])])(
  "rejects incorrect file bytes",
  async (bytes) => {
    network
      .mockResolvedValueOnce(Response.json({ data: [item] }))
      .mockResolvedValueOnce(new Response(new Uint8Array(bytes)));
    expect((await request()).status).toBe(415);
  },
);

it("redacts signed URLs in transport errors", async () => {
  network
    .mockResolvedValueOnce(Response.json({ data: [item] }))
    .mockRejectedValueOnce(new Error(item.download_url));
  const res = await request();
  expect(res.status).toBe(502);
  expect(await res.text()).not.toContain("signature");
});
