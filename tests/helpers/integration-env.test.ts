import { describe, expect, it } from "vitest";
import { describeIntegrationEnv } from "./integration-env";

const DB = "postgresql://user:secret-pass@localhost:54330/ai_ops_test";
const REDIS = "redis://localhost:6390/15";

describe("describeIntegrationEnv", () => {
  it("nothing set: both kinds of suites are skipped, and it says so", () => {
    const report = describeIntegrationEnv({});
    expect(report).toMatchObject({ database: "disabled", redis: "disabled" });
    expect(report.lines.join(" ")).toMatch(/TEST_DATABASE_URL is not set.*SKIPPED/);
    expect(report.lines.join(" ")).toMatch(/TEST_REDIS_URL is not set/);
  });

  it("an empty or blank value counts as not set", () => {
    expect(describeIntegrationEnv({ TEST_DATABASE_URL: "  " }).database).toBe("disabled");
  });

  it("a test database enables the database suites; Redis needs its own variable", () => {
    const report = describeIntegrationEnv({ TEST_DATABASE_URL: DB });
    expect(report).toMatchObject({ database: "enabled", redis: "disabled" });
  });

  it("database + Redis database 15 enables everything", () => {
    const report = describeIntegrationEnv({ TEST_DATABASE_URL: DB, TEST_REDIS_URL: REDIS });
    expect(report).toMatchObject({ database: "enabled", redis: "enabled" });
    expect(report.lines).toEqual([
      'Integration tests: database "ai_ops_test" and Redis database 15 are configured.',
    ]);
  });

  it("Redis outside database 15, or without a database, never enables the BullMQ suites", () => {
    expect(
      describeIntegrationEnv({ TEST_DATABASE_URL: DB, TEST_REDIS_URL: "redis://localhost:6390/0" })
        .redis,
    ).toBe("disabled");
    expect(
      describeIntegrationEnv({ TEST_DATABASE_URL: DB, TEST_REDIS_URL: "redis://localhost:6390" })
        .redis,
    ).toBe("disabled");
    expect(describeIntegrationEnv({ TEST_REDIS_URL: REDIS }).redis).toBe("disabled");
  });

  it("a database whose name lacks `test`, or a malformed URL, is refused (the safety check is mirrored, not weakened)", () => {
    const refused = describeIntegrationEnv({
      TEST_DATABASE_URL: "postgresql://u:p@db.example.com:5432/postgres",
      TEST_REDIS_URL: REDIS,
    });
    expect(refused).toMatchObject({ database: "refused", redis: "disabled" });
    expect(describeIntegrationEnv({ TEST_DATABASE_URL: "not a url" }).database).toBe("refused");
  });

  it("never prints a password, a user, a host or a URL", () => {
    const dump = JSON.stringify([
      describeIntegrationEnv({ TEST_DATABASE_URL: DB, TEST_REDIS_URL: REDIS }),
      describeIntegrationEnv({
        TEST_DATABASE_URL: "postgresql://u:hunter2@prod.example.com:5432/postgres",
      }),
      describeIntegrationEnv({
        TEST_DATABASE_URL: DB,
        TEST_REDIS_URL: "redis://:redispass@cache.example.com:6379/3",
      }),
    ]);
    expect(dump).not.toMatch(
      /secret-pass|hunter2|redispass|localhost|example\.com|postgresql:|redis:\/\//,
    );
  });
});
