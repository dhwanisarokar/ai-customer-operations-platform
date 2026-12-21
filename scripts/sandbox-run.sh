#!/usr/bin/env bash
# Runs ONE command inside the local Resend-inbound sandbox environment and nothing else:
#   bash scripts/sandbox-run.sh <command> [args...]      e.g.  bash scripts/sandbox-run.sh npm run email:check-config
#
# 1. clears every inherited database, Redis, email, provider and dotenv variable (the shell's environment can never leak in);
# 2. loads ONLY .env.sandbox (parsed as KEY=VALUE lines, never executed as shell);
# 3. selects that file for dotenv/Prisma/tsx explicitly (DOTENV_CONFIG_PATH), so `import "dotenv/config"` never opens .env;
# 4. runs scripts/sandbox-preflight.mjs and aborts if any rule fails;
# 5. only then executes the command.
# It prints no value. It never reads or writes .env or .env.prod.
#
# With `--resend` as the first argument it also loads .env.sandbox-resend (an overlay restricted to a fixed list of names, so it can
# never change the database or Redis target) and sets SANDBOX_MODE=resend, which makes the preflight apply the Resend rules.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
SANDBOX_FILE=".env.sandbox"
RESEND_FILE=".env.sandbox-resend"
RESEND_MODE=0
if [ "${1:-}" = "--resend" ]; then RESEND_MODE=1; shift; fi

[ "$#" -ge 1 ] || { echo "usage: bash scripts/sandbox-run.sh <command> [args...]" >&2; exit 2; }
[ -f "$SANDBOX_FILE" ] || { echo "sandbox: $SANDBOX_FILE is missing" >&2; exit 1; }

# 1. Clear the inherited environment (names only are matched; nothing is printed).
while IFS= read -r name; do
  case "$name" in
    DATABASE_URL|TEST_DATABASE_URL|REDIS_URL|TEST_REDIS_URL|DIRECT_URL|SHADOW_DATABASE_URL|NODE_ENV) unset "$name" ;;
    EMAIL_*|RESEND_*|PG*|DOTENV_*|AUTOMATION_QUEUE_DRIVER|REALTIME_DRIVER) unset "$name" ;;
    CLERK_*|NEXT_PUBLIC_CLERK_*|GEMINI_*|LOG_LEVEL|NEXT_TELEMETRY_DISABLED|SANDBOX_*) unset "$name" ;;
  esac
done < <(compgen -e)

# 2. Load only the sandbox file.
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  case "$line" in ''|'#'*) continue ;; esac
  case "$line" in
    [A-Z_]*=*) export "${line%%=*}=${line#*=}" ;;
    *) echo "sandbox: unexpected line in $SANDBOX_FILE (not printed)" >&2; exit 1 ;;
  esac
done < "$SANDBOX_FILE"

# 2b. Resend mode: the overlay, names on an allowlist only (anything else, e.g. DATABASE_URL, aborts).
if [ "$RESEND_MODE" = 1 ]; then
  [ -f "$RESEND_FILE" ] || { echo "sandbox: $RESEND_FILE is missing" >&2; exit 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|'#'*) continue ;; esac
    case "$line" in
      [A-Z_]*=*)
        case "${line%%=*}" in
          EMAIL_PROVIDER|EMAIL_PLATFORM_DOMAIN|EMAIL_PROVIDER_API_KEY|EMAIL_WEBHOOK_SECRET) ;;
          NODE_ENV|NEXT_TELEMETRY_DISABLED|LOG_LEVEL|GEMINI_API_KEY|CLERK_SECRET_KEY) ;;
          NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY|NEXT_PUBLIC_CLERK_SIGN_IN_URL|NEXT_PUBLIC_CLERK_SIGN_UP_URL) ;;
          NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL|NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL) ;;
          SANDBOX_APP_PORT|SANDBOX_FORWARDER_PORT) ;;
          *) echo "sandbox: $RESEND_FILE sets a name that is not allowed (not printed)" >&2; exit 1 ;;
        esac
        export "${line%%=*}=${line#*=}" ;;
      *) echo "sandbox: unexpected line in $RESEND_FILE (not printed)" >&2; exit 1 ;;
    esac
  done < "$RESEND_FILE"
  export SANDBOX_MODE=resend
fi

# 3. Explicit dotenv file (relative: resolved against the repository root, where this script just moved).
export DOTENV_CONFIG_PATH="$SANDBOX_FILE"
export DOTENV_PATH="$SANDBOX_FILE"

# 4. Fail closed.
node scripts/sandbox-preflight.mjs

# 5. Run.
exec "$@"
