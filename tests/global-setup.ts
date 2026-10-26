import { describeIntegrationEnv } from "./helpers/integration-env";

/**
 * Runs once in the main Vitest process, whose environment the workers inherit. It changes nothing: it only says, before the
 * run, whether the integration suites are going to execute or be skipped (see `helpers/integration-env.ts`).
 */
export default function setup() {
  const report = describeIntegrationEnv(process.env);
  for (const line of report.lines) {
    const level =
      report.database === "enabled" && line.startsWith("Integration tests:") ? "log" : "warn";
    console[level](`[tests] ${line}`);
  }
}
