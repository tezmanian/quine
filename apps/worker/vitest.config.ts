import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace-Pakete (@quine/core, @quine/server) direkt aus der Quelle laden, ohne Build.
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
