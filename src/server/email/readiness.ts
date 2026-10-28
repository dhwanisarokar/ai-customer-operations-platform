import { createLogger } from "@/lib/logger";
import { describeEmailProblems, evaluateEmailConfiguration, type EmailConfigState } from "./config";
import { assessInboundAcceptance, emailAvailable, getEmailProvider } from "./index";
import { assessProvider } from "./provider-policy";

const log = createLogger("email-readiness");

/**
 * Is the email subsystem READY to do what its configuration says (Phase D)? Distinct from liveness (`/api/health`: is this
 * process serving and is the database up) and from the worker's health (`/api/health/background`): email is an optional feature,
 * so "off" is a perfectly healthy answer and only a deployment that CHOSE a provider can be degraded.
 *
 * It reads the process environment and the in-memory provider and contacts nothing: no provider API, no database. It is
 * coarse on purpose (it is unauthenticated, like the other health endpoints): states and never variable names, values or
 * provider details. The names go to the log (once per distinct problem set) and to `npm run email:check-config`.
 *
 * It describes THIS process (the web tier). The worker applies the same rules at its own startup and refuses to start when
 * they fail, so a worker that is running has a complete configuration; a stopped worker shows in `/api/health/background`.
 */
export type EmailReadiness = {
  status: "ok" | "degraded";
  email: {
    config: EmailConfigState;
    /** Could a reply be sent right now: a provider is chosen AND passes the capability policy for this environment. */
    sending: "available" | "unavailable" | "off";
    /** Does the inbound webhook accept notifications: a provider and the platform domain are configured. */
    inbound: "accepting" | "unverified" | "off";
  };
};

/**
 * The pure decision; see the tests for the table. "Chosen" is decided by the CONFIGURATION (a provider name is set), not by
 * whether an object could be built: a chosen provider that cannot be built or is refused by the capability policy is
 * degraded, never reported as a healthy "off".
 */
export function evaluateEmailReadiness(input: {
  config: EmailConfigState;
  providerUsable: boolean;
  inboundConfigured: boolean;
  /** Production refuses received mail until the provider's INBOUND readiness is verified (Phase H). Defaults to allowed. */
  inboundVerified?: boolean;
}): EmailReadiness {
  const chosen = input.config !== "disabled";
  const sending = !chosen
    ? "off"
    : input.providerUsable && input.config !== "misconfigured"
      ? "available"
      : "unavailable";
  return {
    status: sending === "unavailable" ? "degraded" : "ok",
    email: {
      config: input.config,
      sending,
      inbound:
        input.inboundConfigured && input.config !== "misconfigured"
          ? input.inboundVerified === false
            ? "unverified"
            : "accepting"
          : "off",
    },
  };
}

let reportedProblems: string | undefined;

/**
 * Readiness of THIS process, from its own environment (`process.env`, the same one startup validated) and the in-memory
 * provider. No parameter: there is no second source that could disagree with the provider it inspects.
 */
export function checkEmailReadiness(): EmailReadiness {
  const production = process.env.NODE_ENV === "production";
  const assessment = evaluateEmailConfiguration("web", process.env, { production });
  let providerUsable = false;
  let inboundConfigured = false;
  let inboundVerified = true;
  if (assessment.state !== "misconfigured") {
    try {
      const provider = getEmailProvider();
      providerUsable = provider !== null && assessProvider(provider, { production }).ok;
      inboundConfigured = emailAvailable();
      inboundVerified = assessInboundAcceptance()?.ok !== false;
    } catch {
      // Cannot happen after a clean evaluation; if it ever does it is a configuration problem, never a crash.
      providerUsable = false;
    }
  }
  if (assessment.problems.length > 0) {
    const signature = describeEmailProblems(assessment.problems).join("; ");
    if (reportedProblems !== signature) {
      reportedProblems = signature;
      log.error({ problems: signature }, "email configuration is incomplete or invalid");
    }
  }
  return evaluateEmailReadiness({
    config: assessment.state,
    providerUsable,
    inboundConfigured,
    inboundVerified,
  });
}
