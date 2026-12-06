import { defineConfig } from "vitest/config";

export default defineConfig({
  // Pakete des Workspace (@factory/core) direkt aus der Quelle laden, ohne Build.
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
