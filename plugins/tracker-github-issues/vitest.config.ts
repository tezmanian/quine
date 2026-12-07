import { defineConfig } from "vitest/config";
import { stripProxyEnv } from "./test/proxy-env.js";

// Wie in plugins/scm-github: In der Sandbox sind HTTP(S)_PROXY und NODE_USE_ENV_PROXY=1 gesetzt; Node schickt fetch
// dann über den Env-Proxy, am msw-Interceptor vorbei. Die Worker erben die Umgebung, also hier entfernen.
stripProxyEnv();

export default defineConfig({
  // Workspace-Pakete (@quine/core) direkt aus der Quelle laden, ohne Build.
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup-no-proxy.ts"],
    testTimeout: 30_000,
  },
});
