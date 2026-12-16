import { defineConfig } from "vitest/config";
import { stripProxyEnv } from "./test/proxy-env.js";

// In der Sandbox sind HTTP(S)_PROXY und NODE_USE_ENV_PROXY=1 gesetzt; die Tests ersetzen `fetch` selbst, die Variablen stören trotzdem
// nicht: Sie werden wie in plugins/tracker-github-issues vor den Worker-Prozessen entfernt.
stripProxyEnv();

export default defineConfig({
  // Workspace-Pakete direkt aus der Quelle laden, ohne Build.
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup-no-proxy.ts"],
    testTimeout: 30_000,
  },
});
