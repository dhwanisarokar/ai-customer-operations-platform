#!/usr/bin/env bash
# Production smoke test of an ALREADY BUILT application (run `npm run build` first). It starts the real server twice:
#   1. with an incomplete production configuration: it must EXIT (never listen) and name only variable names;
#   2. with a complete (placeholder) configuration: it must serve, with the security headers the application promises.
# It uses only the values given in the environment below and never prints them. It talks to NO external service: the
# keys are non-functional placeholders and the database / Redis are whatever DATABASE_URL / REDIS_URL point at (in CI: the
# disposable service containers).
#
# HERMETIC ENVIRONMENT. `next start` (and `next build`) load `.env.production.local`, `.env.local`, `.env.production` and `.env` from the
# project directory, and a variable that is ALREADY DEFINED in the process, even as an empty string, is never overwritten by them (see
# @next/env `processEnv`). So `env -u NAME` is NOT enough: the variable stays undefined and a developer's `.env` fills it in, which hid
# the "incomplete configuration" step on a machine with a `.env`. Every server below is therefore started through `hermetic`, which
# blanks EVERY variable the application's environment schema knows (src/lib/env.ts `SERVER_ENV_KEYS`; a unit test keeps the list below
# in sync) and then sets only what the step needs. An empty value counts as unset for the application, and a developer's files are
# neither read nor printed by this script. (Variables the application never reads cannot change the result.) The NEXT_PUBLIC_* values
# are inlined at BUILD time: build with explicit placeholders (as CI does), never rely on a `.env` for the build either.
# Usage: DATABASE_URL=... REDIS_URL=... [PORT=3100] bash scripts/smoke-production.sh
set -euo pipefail

# Every variable of the application's environment schema (src/lib/env.ts SERVER_ENV_KEYS).
APP_ENV_KEYS="NODE_ENV LOG_LEVEL DATABASE_URL DATABASE_POOL_MAX REDIS_URL CLERK_SECRET_KEY NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY GEMINI_API_KEY GEMINI_GENERATION_MODEL GEMINI_EMBEDDING_MODEL AI_TOOLS_ENABLED AUTOMATION_QUEUE_DRIVER REALTIME_DRIVER EMAIL_PROVIDER EMAIL_PROVIDER_API_KEY RESEND_ATTACHMENT_API_KEY EMAIL_WEBHOOK_SECRET EMAIL_PLATFORM_DOMAIN EMAIL_OUTBOUND_ORG_PER_MINUTE EMAIL_OUTBOUND_ORG_PER_DAY EMAIL_OUTBOUND_USER_PER_MINUTE EMAIL_OUTBOUND_RECIPIENT_PER_HOUR CSP_REPORT_ONLY RAG_MIN_SIMILARITY"
# hermetic NAME=VALUE... command...: production mode, every known variable blank, then the given ones (later assignments win).
hermetic() {
  local blanks=() key
  for key in $APP_ENV_KEYS; do blanks+=("$key="); done
  env "${blanks[@]}" NODE_ENV=production LOG_LEVEL=info "$@"
}

PORT="${PORT:-3100}"
BASE="http://127.0.0.1:${PORT}"
LOG="$(mktemp)"
SERVER_PID=""
fail() { echo "SMOKE FAILED: $*" >&2; exit 1; }
# `npx` starts the real server as a child process: stop the child too, or it keeps the port.
# Stops the server this script started. `kill` of the recorded PID is not enough where the shell's PIDs are not the operating system's
# (Git Bash on Windows): the guard below proves nothing was listening on the port before the run, so anything listening on it now is
# ours, and the fallback stops exactly that listener (and nothing else).
stop_server() {
  [ -n "$SERVER_PID" ] && { pkill -P "$SERVER_PID" 2>/dev/null || true; kill "$SERVER_PID" 2>/dev/null || true; }
  sleep 1
  if curl -s -o /dev/null --max-time 2 "$BASE/" 2>/dev/null; then
    if command -v powershell.exe >/dev/null 2>&1; then
      powershell.exe -NoProfile -Command "Get-NetTCPConnection -LocalPort $PORT -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id \$_.OwningProcess -Force }" >/dev/null 2>&1 || true
    elif command -v lsof >/dev/null 2>&1; then
      kill $(lsof -ti "tcp:$PORT" -sTCP:LISTEN) 2>/dev/null || true
    fi
  fi
}
cleanup() { stop_server; rm -f "$LOG"; }
trap cleanup EXIT

: "${DATABASE_URL:?DATABASE_URL must point at a disposable database}"
: "${REDIS_URL:?REDIS_URL must point at a disposable Redis}"

# The application is started for real against these services, so refuse anything that is not clearly local: this script is
# for disposable databases (CI service containers, a scratch container), never a shared or production one. Set
# SMOKE_ALLOW_NONLOCAL=1 only for a remote service that is also disposable.
host_of() { printf '%s' "$1" | sed -E 's#^[a-z]+://([^@/]*@)?([^:/]+).*#\2#'; }
for url in "$DATABASE_URL" "$REDIS_URL"; do
  case "$(host_of "$url")" in
    localhost|127.0.0.1) ;;
    *) [ "${SMOKE_ALLOW_NONLOCAL:-}" = "1" ] || fail "a service URL points at a non-local host (set SMOKE_ALLOW_NONLOCAL=1 only for a disposable remote service)";;
  esac
done

# Next.js loads these files at start whatever the environment says; the script blanks everything the application reads, so they cannot
# change the result. Only their EXISTENCE is checked here (never their content).
for f in .env.production.local .env.local .env.production .env; do
  if [ -e "$f" ]; then echo "note: $f exists. Next.js loads it, but every variable the application reads is blanked below (the file is not read or printed here)"; fi
done

# A publishable-key-shaped placeholder (the Frontend API host is encoded in the key); not a credential.
PK="${NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:-pk_live_$(printf 'clerk.example.test$' | base64 | tr -d '\n=')}"

# A server already answering on this port (a previous run that was not cleaned up, another app) would make every step below
# meaningless: the new process would die with EADDRINUSE and the checks would talk to the old one.
if curl -s -o /dev/null --max-time 2 "$BASE/" 2>/dev/null; then fail "something is already listening on port ${PORT}: stop it or set PORT to a free port"; fi

echo "== 1. incomplete production configuration must stop the web process"
set +e
hermetic DATABASE_URL="$DATABASE_URL" timeout 60 npx next start -p "$PORT" >"$LOG" 2>&1
STATUS=$?
set -e
[ "$STATUS" -ne 0 ] || fail "the server kept running with an incomplete configuration"
[ "$STATUS" -ne 124 ] || fail "the server did not exit (timeout) with an incomplete configuration"
grep -q "missing required variables" "$LOG" || fail "the error does not say which variables are missing"
for name in REDIS_URL CLERK_SECRET_KEY NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY GEMINI_API_KEY; do
  grep -q "$name" "$LOG" || fail "the error does not name $name"
done
if grep -qF "$DATABASE_URL" "$LOG"; then fail "an error leaked a configuration value"; fi
echo "   ok (exit $STATUS, names only)"

echo "== 1b. an email provider that production must refuse stops the web process (no silent fallback)"
set +e
hermetic DATABASE_URL="$DATABASE_URL" REDIS_URL="$REDIS_URL"   CLERK_SECRET_KEY="${CLERK_SECRET_KEY:-sk_live_placeholder_not_a_real_key}" NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY="$PK"   GEMINI_API_KEY="placeholder-not-a-real-key" EMAIL_PROVIDER=fake EMAIL_PROVIDER_API_KEY="smoke-email-secret-value-0123"   timeout 60 npx next start -p "$PORT" >"$LOG" 2>&1
STATUS=$?
set -e
[ "$STATUS" -ne 0 ] || fail "the server kept running with the fake email provider in production"
[ "$STATUS" -ne 124 ] || fail "the server did not exit (timeout) with the fake email provider in production"
grep -q "EMAIL_PROVIDER" "$LOG" || fail "the error does not name EMAIL_PROVIDER"
if grep -Eq "missing required variables" "$LOG"; then fail "step 1b stopped for a missing variable, not because of the email provider (the rest of the configuration is complete)"; fi
if grep -q "smoke-email-secret-value" "$LOG"; then fail "an error leaked an email credential"; fi
echo "   ok (exit $STATUS, names only)"

echo "== 2. complete configuration serves, with the promised headers"
hermetic DATABASE_URL="$DATABASE_URL" REDIS_URL="$REDIS_URL" \
  CLERK_SECRET_KEY="${CLERK_SECRET_KEY:-sk_live_placeholder_not_a_real_key}" NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY="$PK" \
  GEMINI_API_KEY="placeholder-not-a-real-key" node node_modules/next/dist/bin/next start -p "$PORT" >"$LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -sf -o /dev/null "$BASE/api/health" && break
  kill -0 "$SERVER_PID" 2>/dev/null || { cat "$LOG" >&2; fail "the server exited"; }
  sleep 1
done
curl -sf -o /dev/null "$BASE/api/health" || fail "/api/health did not become healthy"

headers() { curl -s -o /dev/null -D - "$BASE$1" | tr -d '\r'; }
header() { headers "$1" | grep -i "^$2:" | head -1 || true; }

# Safe everywhere.
for path in /api/health /widget/wk_smoke_0123456789 /widget.js; do
  header "$path" "x-content-type-options" | grep -qi nosniff || fail "$path: missing X-Content-Type-Options"
  header "$path" "referrer-policy" | grep -qi "strict-origin-when-cross-origin" || fail "$path: missing Referrer-Policy"
  header "$path" "strict-transport-security" | grep -qi "max-age=" || fail "$path: missing HSTS"
done

# The app can never be framed; the widget page can (it exists to be embedded).
header /api/health "x-frame-options" | grep -qi deny || fail "/api/health: not frame-protected"
header /api/health "content-security-policy" | grep -q "frame-ancestors 'none'" || fail "/api/health: CSP lacks frame-ancestors 'none'"
[ -z "$(header /widget/wk_smoke_0123456789 x-frame-options)" ] || fail "the widget page must not send X-Frame-Options (it is embedded)"
WIDGET_CSP="$(header /widget/wk_smoke_0123456789 content-security-policy)"
[ -n "$WIDGET_CSP" ] || fail "the widget page has no Content-Security-Policy"
echo "$WIDGET_CSP" | grep -q "frame-ancestors" && fail "the widget CSP must not restrict framing"
echo "$WIDGET_CSP" | grep -q "'nonce-" || fail "the widget CSP has no nonce"
echo "$WIDGET_CSP" | grep -Eq "script-src[^;]*('unsafe-inline'|\*|https?:)" && fail "the widget script-src is too permissive"

# A nonce is per request.
N1="$(header /widget/wk_smoke_0123456789 content-security-policy | grep -o "nonce-[A-Za-z0-9+/=]*" | head -1)"
N2="$(header /widget/wk_smoke_0123456789 content-security-policy | grep -o "nonce-[A-Za-z0-9+/=]*" | head -1)"
[ -n "$N1" ] && [ "$N1" != "$N2" ] || fail "the CSP nonce is not unique per request"

# Health: the web tier is healthy; the background tier is reported separately (no worker runs here: it must say so).
BG="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/health/background")"
[ "$BG" = "503" ] || fail "/api/health/background should report 503 while no worker runs (got $BG)"

# Email is off in this deployment: readiness says so (healthy), and the webhook endpoint does not exist. Neither touches a provider.
EMAIL_BODY="$(curl -s "$BASE/api/health/email")"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/health/email")" = "200" ] || fail "/api/health/email should be 200 while email is off"
echo "$EMAIL_BODY" | grep -q '"config":"disabled"' || fail "/api/health/email does not report email as disabled"
echo "$EMAIL_BODY" | grep -Eq 'EMAIL_|SECRET|smoke-email' && fail "/api/health/email names a variable or a value"
WEBHOOK_STATUS="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'x-fake-timestamp: 1' -H 'x-fake-signature: 00' --data '{"type":"delivery"}' "$BASE/api/email/inbound")"
[ "$WEBHOOK_STATUS" = "404" ] || fail "the inbound webhook should not exist while email is off (got $WEBHOOK_STATUS)"

echo "SMOKE OK"
