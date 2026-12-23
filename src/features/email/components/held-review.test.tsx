// @vitest-environment jsdom
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { json, mockApi, renderWithQuery } from "../../../../tests/helpers/query";
import { HeldReview } from "./held-review";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(options: Record<string, unknown> = {}, fail = false) {
  const user = userEvent.setup();
  let message = {
    id: "m1",
    subject: "Invoice question",
    fromAddress: "sender@example.test",
    reason: "UNAUTHENTICATED_SENDER",
    status: "AWAITING_REVIEW",
    receivedAt: "2026-02-01T10:00:00Z",
    body: "<b>Untrusted</b>",
    to: ["support@example.test"],
    cc: [],
    senderAuth: { spf: "unknown", dkim: "unknown" },
    history: [],
    attachments: [],
    ...options,
  };
  const api = mockApi({
    "GET /api/email-held?": () => json(200, { items: [message], total: 1, totalPages: 1 }),
    "GET /api/email-held/m1": () => json(200, { message }),
    "GET /api/conversations?": () =>
      json(200, {
        items: [
          {
            id: "c1",
            subject: "Order 27",
            customer: { name: "Chris" },
            lastMessageAt: message.receivedAt,
          },
        ],
      }),
    "GET /api/customers?": () => json(200, { items: [{ id: "c1", firstName: "Chris" }] }),
    "POST /api/email-held/m1/": (url) => {
      if (fail) return json(409, { error: { message: "Review conflict" } });
      message = {
        ...message,
        status: url.endsWith("reject")
          ? "REJECTED"
          : url.endsWith("convert")
            ? "CONVERTED"
            : "REVIEWED",
      };
      return json(200, { message });
    },
  });
  renderWithQuery(<HeldReview />);
  await user.click(await screen.findByRole("button", { name: /Invoice question/ }));
  await screen.findByText("<b>Untrusted</b>");
  return { user, api };
}

it("shows plain text without changing records and saves a staff classification", async () => {
  const { user, api } = await open();
  expect(api.count("POST", "/api")).toBe(0);
  await user.selectOptions(screen.getByLabelText("Review action"), "classify");
  await user.selectOptions(screen.getByLabelText("Classification"), "SPAM");
  await user.type(screen.getByLabelText("Review note"), " Suspicious ");
  await user.click(screen.getByText("Save classification"));
  await waitFor(() =>
    expect(api.calls).toContainEqual({
      method: "POST",
      url: "/api/email-held/m1/classify",
      body: { classification: "SPAM", note: "Suspicious" },
    }),
  );
});

it("requires confirmation and hides conversion for spam", async () => {
  const { user, api } = await open({ classification: "SPAM", status: "REVIEWED" });
  expect(screen.queryByText("Create customer and conversation")).toBeNull();
  await user.selectOptions(screen.getByLabelText("Review action"), "reject");
  expect(api.count("POST", "/api")).toBe(0);
  await user.click(screen.getByText("Confirm rejection"));
  await waitFor(() => expect(screen.queryByLabelText("Review action")).toBeNull());
  expect(api.count("POST", "/api/email-held/m1/reject")).toBe(1);
});

it.each(["existing_customer", "existing_conversation", "new_customer"])(
  "requires an explicit destination for %s",
  async (mode) => {
    const { user, api } = await open();
    await user.selectOptions(screen.getByLabelText("Review action"), mode);
    const submit = screen.getByText("Confirm and add to inbox");
    if (mode !== "new_customer") {
      expect(submit).toBeDisabled();
      await user.selectOptions(await screen.findByLabelText("Destination"), "c1");
    }
    await user.click(submit);
    await waitFor(() =>
      expect(api.calls).toContainEqual({
        method: "POST",
        url: "/api/email-held/m1/convert",
        body:
          mode === "new_customer"
            ? { mode }
            : { mode, [mode === "existing_customer" ? "customerId" : "conversationId"]: "c1" },
      }),
    );
  },
);

it("keeps conflicts visible", async () => {
  const { user } = await open({}, true);
  await user.selectOptions(screen.getByLabelText("Review action"), "reject");
  await user.click(screen.getByText("Confirm rejection"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Review conflict");
});

it("keeps resolved messages read-only", async () => {
  await open({ status: "CONVERTED", linkedConversationId: "c1" });
  expect(screen.queryByLabelText("Review action")).toBeNull();
  expect(screen.getByText("Open conversation")).toHaveAttribute("href", "/dashboard/inbox?c=c1");
});

it("identifies the held message with a file and shows its details", async () => {
  await open({
    attachmentCount: 1,
    attachments: [{ filename: "invoice.pdf", contentType: "application/pdf", size: 34989 }],
  });
  expect(screen.getByRole("button", { name: /1 attachment/i })).toBeTruthy();
  expect(screen.getByText("invoice.pdf")).toBeTruthy();
  expect(screen.getByText(/34.2 KB/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Download invoice.pdf" })).toHaveAttribute(
    "href",
    "/api/email-attachments/held/m1/0",
  );
});

it("only loads a held image after a staff click and hides actions for unsupported files", async () => {
  const { user } = await open({
    attachmentCount: 2,
    attachments: [
      { filename: "receipt.png", contentType: "image/png", size: 200 },
      { filename: "page.html", contentType: "text/html", size: 100 },
    ],
  });
  expect(screen.queryByRole("img", { name: "receipt.png" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Download page.html" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Preview receipt.png" }));
  expect(await screen.findByRole("img", { name: "receipt.png" })).toHaveAttribute(
    "src",
    "/api/email-attachments/held/m1/0?preview=1",
  );
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
