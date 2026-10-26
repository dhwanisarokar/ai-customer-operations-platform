import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/health/email/route";
import { resetServerEnvForTesting } from "@/lib/env";
import { FakeEmailProvider } from "./fake-provider";
import { setEmailProviderForTesting } from "./index";
import { checkEmailReadiness, evaluateEmailReadiness } from "./readiness";

describe("evaluateEmailReadiness", () => {
  const ready = { config: "ready", providerUsable: true, inboundConfigured: true } as const;

  it("off is healthy: nothing chosen, nothing to be ready for", () => {
    expect(
      evaluateEmailReadiness({
        config: "disabled",
        providerUsable: false,
        inboundConfigured: false,
      }),
    ).toEqual({ status: "ok", email: { config: "disabled", sending: "off", inbound: "off" } });
  });

  it("a chosen, usable provider is ready for sending and for the webhook", () => {
    expect(evaluateEmailReadiness(ready)).toEqual({
      status: "ok",
      email: { config: "ready", sending: "available", inbound: "accepting" },
    });
  });

  it("the fake outside production is ready too (it is a chosen provider the policy accepts)", () => {
    expect(evaluateEmailReadiness({ ...ready, config: "fake" })).toMatchObject({
      status: "ok",
      email: { config: "fake", sending: "available" },
    });
  });

  it("incomplete or invalid configuration is NEVER healthy, whatever else is true, and accepts no webhook", () => {
    for (const providerUsable of [true, false]) {
      for (const inboundConfigured of [true, false]) {
        expect(
          evaluateEmailReadiness({ config: "misconfigured", providerUsable, inboundConfigured }),
        ).toEqual({
          status: "degraded",
          email: { config: "misconfigured", sending: "unavailable", inbound: "off" },
        });
      }
    }
  });

  it("a chosen provider that cannot be used (refused by the capability policy, or no adapter could be built) is degraded, never 'off'", () => {
    for (const config of ["ready", "fake"] as const) {
      expect(
        evaluateEmailReadiness({ config, providerUsable: false, inboundConfigured: true }),
      ).toMatchObject({
        status: "degraded",
        email: { sending: "unavailable" },
      });
    }
  });
});

describe("email readiness of this process (its own environment; no provider call, no database)", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@localhost:5432/ai_ops_test");
    vi.stubEnv("EMAIL_PROVIDER", "");
    vi.stubEnv("EMAIL_PLATFORM_DOMAIN", "");
    resetServerEnvForTesting();
  });
  afterEach(() => {
    setEmailProviderForTesting(undefined);
    vi.unstubAllEnvs();
    resetServerEnvForTesting();
  });

  const env = (vars: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(vars))
      if (value !== undefined) vi.stubEnv(name, value);
    resetServerEnvForTesting();
  };

  it("with email unset: ok and off", () => {
    expect(checkEmailReadiness()).toEqual({
      status: "ok",
      email: { config: "disabled", sending: "off", inbound: "off" },
    });
  });

  it("the fake provider in development or tests: ready without any credential, and the webhook needs the domain", () => {
    env({ EMAIL_PROVIDER: "fake" });
    expect(checkEmailReadiness()).toMatchObject({
      status: "ok",
      email: { config: "fake", sending: "available", inbound: "off" },
    });
    env({ EMAIL_PLATFORM_DOMAIN: "mail.example.test" });
    expect(checkEmailReadiness()).toMatchObject({ email: { inbound: "accepting" } });
  });

  it("production with the fake is degraded, never silently 'fake' and never accepting webhooks", () => {
    env({
      NODE_ENV: "production",
      EMAIL_PROVIDER: "fake",
      EMAIL_PLATFORM_DOMAIN: "mail.example.test",
    });
    expect(checkEmailReadiness()).toEqual({
      status: "degraded",
      email: { config: "misconfigured", sending: "unavailable", inbound: "off" },
    });
  });

  it.each([
    ["an unknown provider name", { EMAIL_PROVIDER: "mystery" }],
    ["a provider with stray whitespace (the schema refuses it)", { EMAIL_PROVIDER: " fake " }],
    ["a malformed platform domain, even with email off", { EMAIL_PLATFORM_DOMAIN: "Not A Domain" }],
  ])("%s is degraded: a bad value is never reported as healthy", (_label, vars) => {
    env(vars);
    expect(checkEmailReadiness()).toMatchObject({
      status: "degraded",
      email: { config: "misconfigured" },
    });
  });

  it("the provider's capability policy still decides 'sending' (an injected provider that is refused)", () => {
    env({ EMAIL_PROVIDER: "fake" });
    const provider = new FakeEmailProvider("s");
    provider.sending = { ...provider.sending, idempotentByKey: true, keyRetentionMs: 1 }; // too short: refused
    setEmailProviderForTesting(provider);
    expect(checkEmailReadiness()).toMatchObject({
      status: "degraded",
      email: { sending: "unavailable" },
    });
  });

  it("the report names no variable and carries no value, however wrong the environment is", () => {
    const outputs = [] as unknown[];
    for (const vars of [
      {
        NODE_ENV: "production",
        EMAIL_PROVIDER: "fake",
        EMAIL_PROVIDER_API_KEY: "key_SECRET_VALUE_123456",
      },
      { EMAIL_PROVIDER: "mystery", EMAIL_WEBHOOK_SECRET: "whsec_SECRET_VALUE_123456789012345" },
      {},
    ]) {
      env(vars);
      outputs.push(checkEmailReadiness());
    }
    expect(JSON.stringify(outputs)).not.toMatch(/EMAIL_|SECRET|key_|whsec_|mystery|fake|mail\./);
  });

  it("is computed without the database or any network call", () => {
    // `getDb` / `fetch` / the provider's `ensureAddress` and `sendEmail` are never reached: spy on them.
    const provider = new FakeEmailProvider("s");
    const send = vi.spyOn(provider, "sendEmail");
    const ensure = vi.spyOn(provider, "ensureAddress");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    env({ EMAIL_PROVIDER: "fake", EMAIL_PLATFORM_DOMAIN: "mail.example.test" });
    setEmailProviderForTesting(provider);
    checkEmailReadiness();
    expect(send).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("GET /api/health/email", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@localhost:5432/ai_ops_test");
    vi.stubEnv("EMAIL_PROVIDER", "");
    vi.stubEnv("EMAIL_PLATFORM_DOMAIN", "");
    resetServerEnvForTesting();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerEnvForTesting();
  });

  it("200 with email off", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      email: { config: "disabled", sending: "off", inbound: "off" },
    });
  });

  it("503 when a provider was chosen but the configuration is not usable (production + fake)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EMAIL_PROVIDER", "fake");
    resetServerEnvForTesting();
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ status: "degraded", email: { config: "misconfigured" } });
    expect(JSON.stringify(body)).not.toMatch(/EMAIL_|fake/);
  });
});
