import { afterEach, describe, expect, it, vi } from "vitest";
import { SERVER_ENV_KEYS, parseServerEnv, resetServerEnvForTesting } from "@/lib/env";
import { productionConfigProblems } from "@/lib/runtime-config";
import {
  evaluateEmailConfiguration,
  describeEmailProblems,
  loadEmailProviderConfig,
  type EmailProcessRole,
} from "./config";
import { checkEmailReadiness } from "./readiness";

/**
 * The consumers of the email configuration must not disagree: for EVERY combination below, "this process would be stopped
 * because of its email configuration" (startup, both roles) is exactly "the check script calls it misconfigured" and exactly
 * "the readiness endpoint is degraded" (web). The combinations include the values a hand-written validator tends to get
 * wrong: stray whitespace, case, blanks, malformed values while email is off.
 */
const production = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://u:p@db.example.test:5432/app",
  REDIS_URL: "rediss://default:p@redis.example.test:6379",
  CLERK_SECRET_KEY: "sk_live_x",
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_x",
  GEMINI_API_KEY: "gemini-key",
};

const providers = [undefined, "", "   ", "fake", " fake ", "FAKE", "mystery", "resend", "Resend"];
const domains = [undefined, "mail.example.test", "Bad Domain"];
const apiKeys = [undefined, "short", "valid-key-value-123", "re_valid_key_value_123"];
const secrets = [
  undefined,
  "short",
  "valid-webhook-secret-0123456789",
  "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3",
];

function* combos() {
  for (const EMAIL_PROVIDER of providers)
    for (const EMAIL_PLATFORM_DOMAIN of domains)
      for (const EMAIL_PROVIDER_API_KEY of apiKeys)
        for (const EMAIL_WEBHOOK_SECRET of secrets) {
          yield {
            EMAIL_PROVIDER,
            EMAIL_PLATFORM_DOMAIN,
            EMAIL_PROVIDER_API_KEY,
            EMAIL_WEBHOOK_SECRET,
          };
        }
}

/** Does startup stop this process because of an EMAIL variable? (Names in its error: the only thing it prints.) */
function startupStopsForEmail(role: EmailProcessRole, source: Record<string, string | undefined>) {
  return productionConfigProblems(role, source).some((line) => /EMAIL_/.test(line));
}

describe("one decision for startup, the check script and readiness", () => {
  it("startup (web and worker) and the check script agree on every combination, in production", () => {
    let stopped = 0;
    let usable = 0;
    for (const email of combos()) {
      const source = { ...production, ...email };
      for (const role of ["web", "worker"] as const) {
        const startup = startupStopsForEmail(role, source);
        const check = evaluateEmailConfiguration(role, source, { production: true });
        expect(
          startup,
          JSON.stringify([
            role,
            Object.keys(email).filter((k) => email[k as keyof typeof email] !== undefined),
          ]),
        ).toBe(check.state === "misconfigured");
        if (startup) stopped++;
        else usable++;
      }
    }
    // The table is not vacuous: it contains both outcomes in quantity.
    expect(stopped).toBeGreaterThan(100);
    expect(usable).toBeGreaterThan(10);
    // ...and a complete Resend configuration is among the usable ones.
    expect(
      productionConfigProblems("web", {
        ...production,
        EMAIL_PROVIDER: "resend",
        EMAIL_PLATFORM_DOMAIN: "mail.example.test",
        EMAIL_PROVIDER_API_KEY: "re_valid_key_value_123",
        EMAIL_WEBHOOK_SECRET: "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3",
      }),
    ).toEqual([]);
  });

  it("the check script and the environment schema agree outside production as well (development never needs credentials)", () => {
    for (const email of combos()) {
      const source = { NODE_ENV: "development", DATABASE_URL: production.DATABASE_URL, ...email };
      for (const role of ["web", "worker"] as const) {
        const check = evaluateEmailConfiguration(role, source, { production: false });
        let schemaRefuses = false;
        try {
          parseServerEnv(source);
        } catch {
          schemaRefuses = true;
        }
        // Anything the schema refuses is a problem for the check script too; the fake and "off" need nothing more.
        if (schemaRefuses) expect(check.state).toBe("misconfigured");
        if (
          !schemaRefuses &&
          email.EMAIL_PROVIDER !== "fake" &&
          email.EMAIL_PROVIDER !== "resend"
        ) {
          expect(check.state).toBe(email.EMAIL_PROVIDER ? "misconfigured" : "disabled");
        }
      }
    }
  });

  describe("readiness agrees with startup (web)", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      resetServerEnvForTesting();
    });

    it.each([...combos()].filter((_, i) => i % 3 === 0))("combination %#", (email) => {
      for (const [name, value] of Object.entries({ ...production, ...email })) {
        if (value === undefined) vi.stubEnv(name, "");
        else vi.stubEnv(name, value);
      }
      resetServerEnvForTesting();
      const source: Record<string, string | undefined> = { ...production, ...email };
      const readiness = checkEmailReadiness();
      // Whenever startup would refuse to run because of email, readiness is degraded and misconfigured: it never says "ok".
      if (startupStopsForEmail("web", source)) {
        expect(readiness).toMatchObject({ status: "degraded", email: { config: "misconfigured" } });
      } else {
        expect(readiness.email.config).not.toBe("misconfigured");
      }
    });
  });
});

describe("kinds are meaningful", () => {
  it("missing, malformed and not_allowed never share a cause", () => {
    const kinds = (source: Record<string, string | undefined>) =>
      evaluateEmailConfiguration(
        "web",
        { ...production, ...source },
        { production: true },
      ).problems.map((p) => `${p.variable}:${p.kind}`);
    expect(kinds({ EMAIL_PROVIDER: "fake" })).toEqual(["EMAIL_PROVIDER:not_allowed"]);
    expect(kinds({ EMAIL_PROVIDER: "mystery" })).toEqual(["EMAIL_PROVIDER:malformed"]);
    // Whitespace around an otherwise valid name: the SCHEMA refuses it, so it is malformed, not "fake" and not "off".
    expect(kinds({ EMAIL_PROVIDER: " fake " })).toEqual(["EMAIL_PROVIDER:malformed"]);
    expect(kinds({ EMAIL_PLATFORM_DOMAIN: "Bad Domain" })).toEqual([
      "EMAIL_PLATFORM_DOMAIN:malformed",
    ]);
  });

  it("every line a human sees names the variable and the kind, and nothing else", () => {
    const lines = describeEmailProblems([
      { variable: "EMAIL_PROVIDER_API_KEY", kind: "missing" },
      { variable: "EMAIL_WEBHOOK_SECRET", kind: "malformed" },
      { variable: "EMAIL_PROVIDER", kind: "not_allowed" },
    ]);
    expect(lines).toEqual([
      "EMAIL_PROVIDER_API_KEY is missing",
      "EMAIL_WEBHOOK_SECRET is malformed",
      "EMAIL_PROVIDER has a value that is not allowed in production",
    ]);
  });
});

describe("the contract a future adapter will use", () => {
  it("loadEmailProviderConfig applies the same decision (schema included) and is the only reader of the credentials", () => {
    // Today nothing calls it (no adapter exists); it must agree with the other consumers anyway.
    expect(() =>
      loadEmailProviderConfig("web", { EMAIL_PROVIDER: " fake " }, { production: false }),
    ).toThrow(/EMAIL_PROVIDER is malformed/);
    expect(
      loadEmailProviderConfig("web", { EMAIL_PROVIDER: "fake" }, { production: false }),
    ).toBeNull();
    expect(loadEmailProviderConfig("worker", {}, { production: true })).toBeNull();
  });

  it("the smoke script blanks every variable the environment schema knows (see scripts/smoke-production.sh)", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const script = readFileSync(
      join(__dirname, "..", "..", "..", "scripts", "smoke-production.sh"),
      "utf8",
    );
    const missing = SERVER_ENV_KEYS.filter((key) => !script.includes(key));
    expect(missing).toEqual([]);
  });
});
