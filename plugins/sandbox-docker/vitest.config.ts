import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace-Pakete (@quine/core) direkt aus der Quelle laden, ohne Build.
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    // Integrationstests starten echte Container; der erste Lauf baut ggf. das Image.
    // Die Obergrenze ist großzügig, weil ein Docker-Dienst in der CI zeitweise langsam ist; sie ist nur eine Grenze, keine Wartezeit.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
