import { defineConfig } from "drizzle-kit";

// Migrationen erzeugen: `pnpm --filter @quine/plugin-storage-sqlite db:generate`
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema.ts",
  out: "./drizzle",
});
