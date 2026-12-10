import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": resolve(import.meta.dirname, "src"), "server-only": resolve(import.meta.dirname, "test/stubs/server-only.ts") },
    conditions: ["source"],
  },
  test: { setupFiles: ["test/setup/timezone.ts"], include: ["test/**/*.test.{ts,tsx}"], testTimeout: 15_000 },
});
