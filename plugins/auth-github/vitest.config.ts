import { defineConfig } from "vitest/config";
import { stripProxyEnv } from "./test/proxy-env.js";

// Die Worker erben die Umgebung dieses Prozesses. Node richtet den Env-Proxy-Dispatcher (NODE_USE_ENV_PROXY=1)
// schon beim Start des Prozesses ein; deshalb müssen die Variablen hier weg, bevor Vitest die Worker startet.
// Nur der Testaufbau ändert sich, der Quellcode und das Verhalten im Betrieb bleiben unberührt.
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
