/**
 * What the integration suites will do with the environment of THIS test process, as plain sentences (Vitest `globalSetup`
 * prints them once per run). It only REPORTS: the guards that actually skip or refuse live where they always did
 * (`tests/helpers/db.ts` for the database, the `/15` check in the BullMQ suites) and this file mirrors their rules, it does
 * not replace them. It never prints a URL or any part of one except the database NAME (no host, no user, no password).
 *
 * Why it exists: a missing `TEST_DATABASE_URL` is not an error, it silently turns every database-backed suite into a skip, and
 * a green "82 passed | 46 skipped" looks like a healthy run. Typical causes are a variable set in another terminal than the one
 * running Vitest, a variable assigned without `export`, or a wrapper (an IDE, an agent tool) that starts its own shell.
 */
export type IntegrationEnvReport = {
  database: "enabled" | "disabled" | "refused";
  redis: "enabled" | "disabled";
  lines: string[];
};

export function describeIntegrationEnv(
  env: Record<string, string | undefined>,
): IntegrationEnvReport {
  const lines: string[] = [];
  const databaseUrl = env.TEST_DATABASE_URL?.trim();
  const redisUrl = env.TEST_REDIS_URL?.trim();

  let database: IntegrationEnvReport["database"] = "disabled";
  let databaseName = "";
  if (!databaseUrl) {
    lines.push(
      "TEST_DATABASE_URL is not set in the environment of the Vitest process: every database-backed integration suite will be SKIPPED (a green run is not proof they passed). " +
        "In Git Bash, `export TEST_DATABASE_URL=...` in the SAME shell that runs `npx vitest`.",
    );
  } else {
    try {
      databaseName = new URL(databaseUrl).pathname.slice(1);
    } catch {
      databaseName = "";
    }
    if (!databaseName) {
      database = "refused";
      lines.push(
        "TEST_DATABASE_URL is set but is not a valid database URL: the integration suites will refuse to run.",
      );
    } else if (!/test/i.test(databaseName)) {
      database = "refused";
      lines.push(
        `TEST_DATABASE_URL names the database "${databaseName}": its name must contain "test", so the integration suites will refuse to run (they truncate tables).`,
      );
    } else {
      database = "enabled";
    }
  }

  let redis: IntegrationEnvReport["redis"] = "disabled";
  if (!redisUrl) {
    lines.push("TEST_REDIS_URL is not set: the real BullMQ suites will be SKIPPED.");
  } else if (!/\/15$/.test(redisUrl)) {
    lines.push(
      "TEST_REDIS_URL does not end in /15: the real BullMQ suites will be SKIPPED (they flush that Redis database, so only database 15 is accepted).",
    );
  } else if (database !== "enabled") {
    lines.push(
      "TEST_REDIS_URL is set but the BullMQ suites also need a usable TEST_DATABASE_URL: they will be SKIPPED.",
    );
  } else {
    redis = "enabled";
  }

  if (database === "enabled") {
    lines.unshift(
      `Integration tests: database "${databaseName}" ${redis === "enabled" ? "and Redis database 15 are" : "is"} configured.`,
    );
  }
  return { database, redis, lines };
}
