import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace-Pakete (@quine/core) direkt aus der Quelle laden, ohne Build.
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    // Integrationstests starten echte Container; der erste Lauf baut ggf. das Image.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
