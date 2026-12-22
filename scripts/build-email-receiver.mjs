import { build } from "esbuild";
import { X509Certificate } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";

// Only this directory is uploaded. Never copy environment files or the Next.js application.
const dir = "out/resend-receiver";
await mkdir(dir + "/api/email", { recursive: true });
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
// Embed only the public Supabase trust anchor. No runtime filesystem access is required.
const root = new X509Certificate(await readFile("scripts/certs/prod-ca-2021.crt"));
if (!root.ca || !root.verify(root.publicKey) || Date.parse(root.validTo) <= Date.now()) {
  throw new Error("Invalid or expired Supabase root certificate");
}
const manifest = {
  name: "resend-receiver",
  private: true,
  type: "module",
  engines: { node: "22.x" },
  dependencies: { pg: lock.packages["node_modules/pg"].version },
};
await build({
  entryPoints: ["src/server/email/vercel-receiver.ts"],
  platform: "node",
  target: "node22",
  bundle: true,
  format: "esm",
  external: ["pg"],
  define: { SUPABASE_DATABASE_CA: JSON.stringify(root.toString()) },
  outfile: dir + "/api/email/inbound.mjs",
});
await writeFile(dir + "/package.json", JSON.stringify(manifest, null, 2));
await writeFile(dir + "/.vercelignore", ".env*\n.vercel/\n.gitignore\nnode_modules/\n*.log\n");
console.log("Receiver built in " + dir);
