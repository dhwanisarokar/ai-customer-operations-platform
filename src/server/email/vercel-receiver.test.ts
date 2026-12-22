import { afterEach, expect, it, vi } from "vitest";
import {
  WEBHOOK_SECRET,
  resendEvent,
  signedResendWebhook,
} from "../../../tests/helpers/resend-mock";
import { receive } from "./vercel-receiver";
import { MAX_WEBHOOK_BODY_BYTES } from "./webhook-body";

const endpoint = "https://example.test/api/email/inbound";
function signed(type = "email.received", at = new Date()) {
  const { headers, rawBody } = signedResendWebhook(
    resendEvent(type, { email_id: "abc123", subject: "private" }),
    { id: "msg_1", at },
  );
  return new Request(endpoint, { method: "POST", headers, body: rawBody });
}
afterEach(() => vi.unstubAllEnvs());
it("queues only signed identifiers and reports a duplicate on replay after consumption", async () => {
  vi.stubEnv("EMAIL_WEBHOOK_SECRET", WEBHOOK_SECRET);
  const save = vi.fn().mockResolvedValueOnce("quarantined").mockResolvedValueOnce("duplicate");
  expect(await (await receive(signed(), save)).json()).toEqual({ status: "quarantined" });
  expect(save).toHaveBeenCalledWith("resend:msg_1", "abc123");
  expect(await (await receive(signed(), save)).json()).toEqual({ status: "duplicate" });
});
it("rejects invalid input before storage and ignores signed non-inbound events", async () => {
  vi.stubEnv("EMAIL_WEBHOOK_SECRET", WEBHOOK_SECRET);
  const save = vi.fn();
  expect((await receive(new Request(endpoint), save)).status).toBe(405);
  expect((await receive(new Request(endpoint, { method: "POST", body: "{}" }), save)).status).toBe(
    400,
  );
  const tampered = signed();
  expect(
    (
      await receive(
        new Request(endpoint, { method: "POST", headers: tampered.headers, body: "{}" }),
        save,
      )
    ).status,
  ).toBe(401);
  expect((await receive(signed("email.received", new Date(0)), save)).status).toBe(401);
  expect(
    (
      await receive(
        new Request(endpoint, { method: "POST", body: "a".repeat(MAX_WEBHOOK_BODY_BYTES + 1) }),
        save,
      )
    ).status,
  ).toBe(413);
  expect(await (await receive(signed("email.opened"), save)).json()).toEqual({ status: "ignored" });
  expect(save).not.toHaveBeenCalled();
});
it("does not acknowledge unavailable storage, a full queue, or missing secrets", async () => {
  const save = vi.fn().mockResolvedValueOnce("full").mockRejectedValueOnce(Error("private"));
  vi.stubEnv("EMAIL_WEBHOOK_SECRET", "");
  expect((await receive(signed(), save)).status).toBe(503);
  expect(save).not.toHaveBeenCalled();
  vi.stubEnv("EMAIL_WEBHOOK_SECRET", WEBHOOK_SECRET);
  expect((await receive(signed(), save)).status).toBe(503);
  const response = await receive(signed(), save);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("private");
});
