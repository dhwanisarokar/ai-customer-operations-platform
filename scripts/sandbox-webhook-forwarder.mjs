/**
 * Allowlist-only forwarder in front of the local sandbox app. A tunnel (later, separately approved) points HERE, never at `next dev`,
 * so the rest of the local app is unreachable from outside.
 *
 *   bash scripts/sandbox-run.sh --resend node scripts/sandbox-webhook-forwarder.mjs
 *
 * Accepts exactly `POST /api/email/inbound` (no query string). Everything else is answered 404 and never forwarded. The body is capped
 * at the application's own 256 KiB limit before anything is forwarded; only the Svix headers and content-type are passed on, to
 * 127.0.0.1 only. Logs a status and a size per request: never a header, body, id or address.
 */
import http from "node:http";

const PATH = "/api/email/inbound";
const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 8 * 1024;
const FORWARD_HEADERS = ["svix-id", "svix-timestamp", "svix-signature", "content-type"];
const LOOPBACK = "127.0.0.1";

if (process.env.SANDBOX_MODE !== "resend") {
  console.error(
    "forwarder: run it through `scripts/sandbox-run.sh --resend` (preflight not applied)",
  );
  process.exit(1);
}
const appPort = Number(process.env.SANDBOX_APP_PORT);
const listenPort = Number(process.env.SANDBOX_FORWARDER_PORT);
if (!Number.isInteger(appPort) || !Number.isInteger(listenPort) || appPort === listenPort) {
  console.error("forwarder: invalid ports");
  process.exit(1);
}

function reply(res, status, text = "") {
  res.writeHead(status, {
    "content-type": "text/plain",
    "content-length": Buffer.byteLength(text),
    connection: "close",
  });
  res.end(text);
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  const done = (status, size) =>
    console.log(`forwarder: ${status} in ${Date.now() - started}ms (${size} bytes in)`);

  if (req.method !== "POST" || req.url !== PATH) {
    reply(res, 404, "not found");
    done(404, 0);
    return;
  }
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY) {
    reply(res, 413, "too large");
    done(413, 0);
    req.destroy();
    return;
  }

  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY && !aborted) {
      aborted = true;
      reply(res, 413, "too large");
      done(413, size);
      req.destroy();
      return;
    }
    if (!aborted) chunks.push(chunk);
  });
  req.on("error", () => {
    aborted = true;
  });
  req.on("end", () => {
    if (aborted) return;
    const body = Buffer.concat(chunks);
    const headers = { host: `${LOOPBACK}:${appPort}`, "content-length": body.length };
    for (const name of FORWARD_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string" && value.length <= 4096) headers[name] = value;
    }
    const upstream = http.request(
      { host: LOOPBACK, port: appPort, method: "POST", path: PATH, headers, timeout: 15_000 },
      (answer) => {
        const parts = [];
        let received = 0;
        answer.on("data", (chunk) => {
          received += chunk.length;
          if (received <= MAX_RESPONSE) parts.push(chunk);
        });
        answer.on("end", () => {
          const status = answer.statusCode ?? 502;
          const payload = Buffer.concat(parts);
          res.writeHead(status, {
            "content-type": "application/json",
            "content-length": payload.length,
            connection: "close",
          });
          res.end(payload);
          done(status, size);
        });
      },
    );
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", () => {
      reply(res, 502, "upstream unavailable");
      done(502, size);
    });
    upstream.end(body);
  });
});

server.requestTimeout = 20_000;
server.headersTimeout = 10_000;
server.listen(listenPort, LOOPBACK, () => {
  console.log(
    `forwarder: listening on ${LOOPBACK}:${listenPort} -> ${LOOPBACK}:${appPort} (POST ${PATH} only)`,
  );
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => server.close(() => process.exit(0)));
