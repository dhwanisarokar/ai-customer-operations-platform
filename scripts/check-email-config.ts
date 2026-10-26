/**
 * Validates the EMAIL configuration of the current environment WITHOUT starting anything, reading the database or contacting a
 * provider. Names and kinds only: a value (or a fragment of one) is never printed.
 *
 *   npm run email:check-config -- [--role web|worker] [--production]
 *
 * `--production` applies the production rules (the fake provider is refused) even from a developer shell, to check a
 * deployment's variables before releasing. Exit code 0 = usable (or email is off), 1 = misconfigured, 2 = bad arguments.
 */
import "dotenv/config";
import { describeEmailProblems, evaluateEmailConfiguration } from "@/server/email/config";

const args = process.argv.slice(2);
const roleIndex = args.indexOf("--role");
const role = roleIndex >= 0 ? args[roleIndex + 1] : "web";
if (role !== "web" && role !== "worker") {
  console.error("Usage: npm run email:check-config -- [--role web|worker] [--production]");
  process.exit(2);
}
const production = args.includes("--production") || process.env.NODE_ENV === "production";
const result = evaluateEmailConfiguration(role, process.env, { production });

console.log(
  `role: ${role}  rules: ${production ? "production" : "development"}  state: ${result.state}`,
);
for (const line of describeEmailProblems(result.problems)) console.error(`  problem: ${line}`);
for (const line of result.warnings) console.warn(`  warning: ${line}`);
process.exit(result.state === "misconfigured" ? 1 : 0);
