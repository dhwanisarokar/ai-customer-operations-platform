import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { productionConfigProblems } from "@/lib/runtime-config";
import {
  EMAIL_ENV,
  EmailConfigError,
  assessEmailConfig,
  describeEmailProblems,
  evaluateEmailConfiguration,
  loadEmailProviderConfig,
} from "./config";
import { Secret } from "./secret";

// A provider name that exists only for these tests (the build knows only "fake"): it proves the contract without
// selecting, or even naming, a real provider.
const LIVE = "acme-mail";
const options = (production: boolean) => ({ production, knownProviders: ["fake", LIVE] });

const API_KEY = "key_THIS_VALUE_MUST_NEVER_APPEAR_ANYWHERE_0123";
const WEBHOOK_SECRET = "whsec_THIS_VALUE_MUST_NEVER_APPEAR_0123456789abcdef";
const complete = {
  EMAIL_PROVIDER: LIVE,
  EMAIL_PLATFORM_DOMAIN: "mail.example.test",
  EMAIL_PROVIDER_API_KEY: API_KEY,
  EMAIL_WEBHOOK_SECRET: WEBHOOK_SECRET,
};

describe("email is off, or the fake, without any credentials", () => {
  it("no provider chosen: disabled, in every environment, even with nothing else set", () => {
    for (const production of [false, true]) {
      for (const role of ["web", "worker"] as const) {
        expect(assessEmailConfig(role, {}, options(production))).toEqual({
          state: "disabled",
          problems: [],
          warnings: [],
        });
      }
    }
  });

  it("an EMPTY provider is unset; whitespace around a name or another case is a malformed name, never quietly corrected", () => {
    expect(assessEmailConfig("web", { EMAIL_PROVIDER: "" }, options(false)).state).toBe("disabled");
    for (const name of ["   ", " fake ", "FAKE", "Fake"]) {
      expect(assessEmailConfig("web", { EMAIL_PROVIDER: name }, options(false))).toMatchObject({
        state: "misconfigured",
        problems: [{ variable: "EMAIL_PROVIDER", kind: "malformed" }],
      });
    }
  });

  it("the fake provider needs no credentials and no domain outside production (tests, local development)", () => {
    for (const role of ["web", "worker"] as const) {
      expect(assessEmailConfig(role, { EMAIL_PROVIDER: "fake" }, options(false))).toEqual({
        state: "fake",
        problems: [],
        warnings: [],
      });
    }
  });

  it("the fake is NOT allowed in production, and nothing falls back to it", () => {
    for (const role of ["web", "worker"] as const) {
      expect(assessEmailConfig(role, { EMAIL_PROVIDER: "fake" }, options(true))).toMatchObject({
        state: "misconfigured",
        problems: [{ variable: "EMAIL_PROVIDER", kind: "not_allowed" }],
      });
      // A complete live configuration that is invalid in one detail never degrades into "fake" or "disabled".
      expect(
        assessEmailConfig(role, { ...complete, EMAIL_PROVIDER_API_KEY: "x" }, options(true)).state,
      ).toBe("misconfigured");
    }
  });

  it("credentials without a provider are a harmless warning that names the variable", () => {
    const result = assessEmailConfig("web", { EMAIL_PROVIDER_API_KEY: API_KEY }, options(true));
    expect(result.state).toBe("disabled");
    expect(result.warnings).toEqual([
      "EMAIL_PROVIDER_API_KEY is set but EMAIL_PROVIDER is not: email stays off and it is ignored",
    ]);
  });

  it("an unknown provider name is malformed (this build cannot run it)", () => {
    expect(assessEmailConfig("web", { EMAIL_PROVIDER: "mystery" }, options(false))).toMatchObject({
      state: "misconfigured",
      problems: [{ variable: "EMAIL_PROVIDER", kind: "malformed" }],
    });
  });
});

describe("a live provider", () => {
  it("a complete web and a complete worker configuration are ready", () => {
    expect(assessEmailConfig("web", complete, options(true))).toMatchObject({
      state: "ready",
      problems: [],
    });
    expect(assessEmailConfig("worker", complete, options(true))).toMatchObject({
      state: "ready",
      problems: [],
    });
  });

  it("the worker needs only the provider and the API key; the web process also needs the domain and the webhook secret", () => {
    const workerEnv = { EMAIL_PROVIDER: LIVE, EMAIL_PROVIDER_API_KEY: API_KEY };
    expect(assessEmailConfig("worker", workerEnv, options(true)).state).toBe("ready");
    expect(assessEmailConfig("web", workerEnv, options(true)).problems).toEqual([
      { variable: "EMAIL_PLATFORM_DOMAIN", kind: "missing" },
      { variable: "EMAIL_WEBHOOK_SECRET", kind: "missing" },
    ]);
  });

  it.each(["EMAIL_PLATFORM_DOMAIN", "EMAIL_PROVIDER_API_KEY", "EMAIL_WEBHOOK_SECRET"])(
    "a missing %s is reported as MISSING (unset, empty and blank alike) in production and development",
    (name) => {
      for (const production of [true, false]) {
        for (const value of [undefined, "", "   "]) {
          const result = assessEmailConfig(
            "web",
            { ...complete, [name]: value },
            options(production),
          );
          expect(result.state).toBe("misconfigured");
          expect(result.problems).toEqual([{ variable: name, kind: "missing" }]);
        }
      }
    },
  );

  it.each([
    ["EMAIL_PLATFORM_DOMAIN", "Mail.Example.test"],
    ["EMAIL_PLATFORM_DOMAIN", "not a domain"],
    ["EMAIL_PROVIDER_API_KEY", "short"],
    ["EMAIL_PROVIDER_API_KEY", "has a space inside the key value"],
    ["EMAIL_PROVIDER_API_KEY", "x".repeat(513)],
    ["EMAIL_PROVIDER_API_KEY", "key\u0007with-control-character"],
    ["EMAIL_WEBHOOK_SECRET", "too-short-secret"],
    ["EMAIL_WEBHOOK_SECRET", "a secret that contains whitespace in it"],
  ])("%s = a malformed value is reported as MALFORMED, not missing", (name, bad) => {
    const result = assessEmailConfig("web", { ...complete, [name]: bad }, options(true));
    expect(result.state).toBe("misconfigured");
    expect(result.problems).toEqual([{ variable: name, kind: "malformed" }]);
  });

  it("reports every problem at once", () => {
    const result = assessEmailConfig(
      "web",
      { EMAIL_PROVIDER: LIVE, EMAIL_WEBHOOK_SECRET: "short" },
      options(true),
    );
    expect(result.problems.map((p) => `${p.variable}:${p.kind}`)).toEqual([
      "EMAIL_PLATFORM_DOMAIN:missing",
      "EMAIL_PROVIDER_API_KEY:missing",
      "EMAIL_WEBHOOK_SECRET:malformed",
    ]);
  });

  it("web and worker apply the same rule to every variable they share", () => {
    const cases: Record<string, string | undefined>[] = [
      {},
      { EMAIL_PROVIDER_API_KEY: "short" },
      { EMAIL_PROVIDER_API_KEY: API_KEY },
      { EMAIL_PROVIDER_API_KEY: "   " },
      { EMAIL_PROVIDER_API_KEY: "bad key" },
    ];
    for (const extra of cases) {
      const source = { EMAIL_PROVIDER: LIVE, ...extra };
      const forWorker = assessEmailConfig("worker", source, options(true)).problems;
      const forWeb = assessEmailConfig("web", source, options(true)).problems;
      // Whatever stops the worker also stops the web process; the web process only adds what only it uses.
      for (const problem of forWorker) expect(forWeb).toContainEqual(problem);
      for (const problem of forWeb.filter(
        (p) => !forWorker.some((w) => w.variable === p.variable),
      )) {
        expect(["EMAIL_PLATFORM_DOMAIN", "EMAIL_WEBHOOK_SECRET"]).toContain(problem.variable);
      }
    }
  });
});

describe("secrets never appear", () => {
  it("not in an assessment, a problem list or an error, whatever is wrong", () => {
    const sources = [
      complete,
      { ...complete, EMAIL_WEBHOOK_SECRET: "x" },
      { ...complete, EMAIL_PLATFORM_DOMAIN: "BAD DOMAIN" },
      { EMAIL_PROVIDER: LIVE, EMAIL_PROVIDER_API_KEY: API_KEY },
      { EMAIL_PROVIDER_API_KEY: API_KEY, EMAIL_WEBHOOK_SECRET: WEBHOOK_SECRET },
    ];
    for (const source of sources) {
      const result = assessEmailConfig("web", source, options(true));
      const text = JSON.stringify(result) + describeEmailProblems(result.problems).join(" ");
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain(WEBHOOK_SECRET);
      expect(text).not.toContain("THIS_VALUE_MUST_NEVER");
      try {
        loadEmailProviderConfig("web", source, options(true));
      } catch (error) {
        expect(String(error)).not.toContain("THIS_VALUE_MUST_NEVER");
        expect(error).toBeInstanceOf(EmailConfigError);
      }
    }
  });

  it("the typed config carries Secret objects that print as [redacted] everywhere", () => {
    const config = loadEmailProviderConfig("web", complete, options(true))!;
    expect(config.provider).toBe(LIVE);
    expect(config.platformDomain).toBe("mail.example.test");
    expect(config.apiKey).toBeInstanceOf(Secret);
    expect(config.apiKey.reveal()).toBe(API_KEY);
    expect(config.webhookSecret?.reveal()).toBe(WEBHOOK_SECRET);
    const printed = [
      JSON.stringify(config),
      String(config.apiKey),
      `${config.webhookSecret}`,
      inspect(config, { depth: 5 }),
      JSON.stringify({ ...config }),
    ].join(" ");
    expect(printed).not.toContain(API_KEY);
    expect(printed).not.toContain(WEBHOOK_SECRET);
    expect(printed).toContain("[redacted]");
  });

  it("the worker's config has no webhook secret and no domain", () => {
    const config = loadEmailProviderConfig("worker", complete, options(true))!;
    expect(config.webhookSecret).toBeNull();
    expect(config.platformDomain).toBeNull();
  });

  it("loading gives null for off and for the fake, and throws names only for a broken live configuration", () => {
    expect(loadEmailProviderConfig("web", {}, options(true))).toBeNull();
    expect(loadEmailProviderConfig("web", { EMAIL_PROVIDER: "fake" }, options(false))).toBeNull();
    expect(() => loadEmailProviderConfig("web", { EMAIL_PROVIDER: LIVE }, options(true))).toThrow(
      /EMAIL_PROVIDER_API_KEY is missing/,
    );
  });
});

describe("the web process and the worker share one startup rule", () => {
  const base = {
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://u:p@db.example.test:5432/app",
    REDIS_URL: "rediss://default:p@redis.example.test:6379",
    CLERK_SECRET_KEY: "sk_live_x",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_x",
    GEMINI_API_KEY: "gemini-key",
  };

  it("production with email off is complete for both processes", () => {
    expect(productionConfigProblems("web", base)).toEqual([]);
    expect(productionConfigProblems("worker", base)).toEqual([]);
  });

  it.each(["web", "worker"] as const)(
    "production with the fake provider stops the %s, naming only EMAIL_PROVIDER",
    (role) => {
      const problems = productionConfigProblems(role, { ...base, EMAIL_PROVIDER: "fake" });
      expect(problems.join(" ")).toContain("EMAIL_PROVIDER");
      expect(problems.join(" ")).not.toContain("fake");
    },
  );

  it.each(["web", "worker"] as const)(
    "production with an unknown provider stops the %s",
    (role) => {
      const problems = productionConfigProblems(role, { ...base, EMAIL_PROVIDER: "mystery" });
      expect(problems.join(" ")).toContain("EMAIL_PROVIDER");
      expect(problems.join(" ")).not.toContain("mystery");
    },
  );

  it("development and tests never need email credentials (the startup check is a no-op outside production)", async () => {
    const { assertRuntimeConfig } = await import("@/lib/runtime-config");
    for (const env of ["development", "test"]) {
      expect(() =>
        assertRuntimeConfig("web", { NODE_ENV: env, EMAIL_PROVIDER: "fake" }),
      ).not.toThrow();
      expect(() => assertRuntimeConfig("worker", { NODE_ENV: env })).not.toThrow();
    }
  });
});

describe("credentials stay on the server", () => {
  const root = join(__dirname, "..", "..", "..");
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (name === "generated" || name === "node_modules") return [];
      if (statSync(full).isDirectory()) return sourceFiles(full);
      return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
    });

  it("no email credential variable is a NEXT_PUBLIC_* variable", () => {
    for (const name of Object.values(EMAIL_ENV))
      expect(name.startsWith("NEXT_PUBLIC_")).toBe(false);
  });

  it("no client component and nothing under components, features or hooks reads or imports them", () => {
    const offenders = sourceFiles(join(root, "src")).filter((file) => {
      const text = readFileSync(file, "utf8");
      const clientCode =
        /^\s*["']use client["']/m.test(text) ||
        /[\\/]src[\\/](components|features|hooks)[\\/]/.test(file);
      return (
        clientCode &&
        /EMAIL_PROVIDER_API_KEY|RESEND_ATTACHMENT_API_KEY|EMAIL_WEBHOOK_SECRET|server\/email\/(config|secret)/.test(
          text,
        )
      );
    });
    expect(offenders).toEqual([]);
  });
});

describe("Resend (the real provider this build knows)", () => {
  const RESEND_KEY = "re_TestKey_0123456789abcdef";
  const RESEND_SECRET = "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3";
  const resend = {
    EMAIL_PROVIDER: "resend",
    EMAIL_PLATFORM_DOMAIN: "mail.example.test",
    EMAIL_PROVIDER_API_KEY: RESEND_KEY,
    EMAIL_WEBHOOK_SECRET: RESEND_SECRET,
  };
  const real = (
    role: "web" | "worker",
    source: Record<string, string | undefined>,
    production = true,
  ) => evaluateEmailConfiguration(role, source, { production });

  it("is a known provider: complete web and worker configurations are ready, in production too", () => {
    for (const production of [true, false]) {
      expect(real("web", resend, production)).toMatchObject({ state: "ready", problems: [] });
      expect(
        real(
          "worker",
          { EMAIL_PROVIDER: "resend", EMAIL_PROVIDER_API_KEY: RESEND_KEY },
          production,
        ),
      ).toMatchObject({
        state: "ready",
      });
    }
  });

  it.each([
    ["a key without the re_ prefix", { EMAIL_PROVIDER_API_KEY: "sk_test_0123456789abcdef" }],
    ["a key that is only the prefix", { EMAIL_PROVIDER_API_KEY: "re_" }],
    ["a key with a space", { EMAIL_PROVIDER_API_KEY: "re_has a space in it" }],
    [
      "a generic long secret instead of whsec_",
      { EMAIL_WEBHOOK_SECRET: "a-long-generic-secret-0123456789" },
    ],
    [
      "a whsec_ value that is not base64",
      { EMAIL_WEBHOOK_SECRET: "whsec_this is not base64 at all!!" },
    ],
    [
      "a whsec_ value that decodes to too few bytes",
      { EMAIL_WEBHOOK_SECRET: "whsec_YWJjZGVmZ2hpamtsbW5vcHFy".slice(0, 14) },
    ],
  ])("%s is MALFORMED (present, wrong shape), not missing", (_label, patch) => {
    const [name] = Object.keys(patch);
    expect(real("web", { ...resend, ...patch }).problems).toEqual([
      { variable: name, kind: "malformed" },
    ]);
  });

  it.each(["EMAIL_PROVIDER_API_KEY", "EMAIL_WEBHOOK_SECRET", "EMAIL_PLATFORM_DOMAIN"])(
    "a missing %s is MISSING",
    (name) => {
      expect(real("web", { ...resend, [name]: undefined }).problems).toEqual([
        { variable: name, kind: "missing" },
      ]);
    },
  );

  it("the worker neither needs nor judges the webhook secret or the domain", () => {
    const workerEnv = {
      EMAIL_PROVIDER: "resend",
      EMAIL_PROVIDER_API_KEY: RESEND_KEY,
      EMAIL_WEBHOOK_SECRET: "garbage",
    };
    expect(assessEmailConfig("worker", workerEnv, { production: true }).state).toBe("ready");
  });

  it("never falls back to the fake: a broken Resend configuration is misconfigured, never 'fake' or 'disabled'", () => {
    for (const production of [true, false]) {
      expect(real("web", { ...resend, EMAIL_PROVIDER_API_KEY: undefined }, production).state).toBe(
        "misconfigured",
      );
    }
  });

  it("the secrets stay out of every diagnostic", () => {
    const result = real("web", { ...resend, EMAIL_WEBHOOK_SECRET: "bad" });
    const text = JSON.stringify(result) + describeEmailProblems(result.problems).join(" ");
    expect(text).not.toContain(RESEND_KEY);
    expect(text).not.toContain(RESEND_SECRET);
  });
});
