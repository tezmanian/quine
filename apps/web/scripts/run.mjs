// Startet `next start` auf QUINE_WEB_HOST:QUINE_WEB_PORT (Standard 127.0.0.1:3000). Vorher: pnpm --filter @quine/web build.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const next = require.resolve("next/dist/bin/next");
const port = process.env.QUINE_WEB_PORT ?? "3000";
const host = process.env.QUINE_WEB_HOST ?? "127.0.0.1";

// Außerhalb von 127.0.0.1 nur mit Passwort (Entscheidung 0014, Punkt 2); dieselbe Regel wie `accessMode` in src/lib/session.ts.
const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host.trim().toLowerCase());
if (!loopback && (process.env.QUINE_WEB_PASSWORD ?? "").trim() === "") {
  console.error(`QUINE_WEB_HOST=${host} ist von außen erreichbar: Die Web-UI startet dafür nur mit QUINE_WEB_PASSWORD.`);
  process.exit(1);
}
const child = spawn(process.execPath, [next, "start", "-H", host, "-p", port], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
