// Startet `next start` auf QUINE_WEB_HOST:QUINE_WEB_PORT (Standard 127.0.0.1:3000). Vorher: pnpm --filter @quine/web build.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const next = require.resolve("next/dist/bin/next");
const port = process.env.QUINE_WEB_PORT ?? "3000";
const host = process.env.QUINE_WEB_HOST ?? "127.0.0.1";
const child = spawn(process.execPath, [next, "start", "-H", host, "-p", port], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
