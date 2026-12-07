import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROXY_VARS } from "./proxy-env.js";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const vitestBin = join(pkgDir, "node_modules", "vitest", "vitest.mjs");

describe("msw bei gesetzten Proxy-Variablen (Sandbox)", () => {
  it("im Testprozess sind keine Proxy-Variablen mehr gesetzt", () => {
    for (const name of PROXY_VARS) expect(process.env[name], name).toBeUndefined();
  });

  it("die provider-Tests laufen grün, wenn HTTP(S)_PROXY auf eine nicht erreichbare Adresse zeigt und NODE_USE_ENV_PROXY=1 gesetzt ist", () => {
    const proxy = "http://127.0.0.1:9";
    const r = spawnSync(process.execPath, [vitestBin, "run", "test/provider.test.ts"], {
      cwd: pkgDir,
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        http_proxy: proxy,
        https_proxy: proxy,
        NODE_USE_ENV_PROXY: "1",
        NO_PROXY: "",
        no_proxy: "",
        // Ohne Farben: In der CI setzt Vitest sonst Steuerzeichen zwischen „Tests“ und die Zahl.
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      },
    });
    const out = `${r.stdout}\n${r.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
    expect(r.status, out).toBe(0);
    expect(out).toMatch(/Tests\s+\d+ passed/);
  }, 130_000);
});
