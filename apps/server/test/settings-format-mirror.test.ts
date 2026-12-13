import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FORMAT_VALIDATORS } from "../src/settings.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Liest die Werte der `format?:`-Union aus dem Quelltext; schlägt klar fehl, wenn das Muster fehlt. */
function webFormats(file: string): string[] {
  const source = readFileSync(resolve(root, file), "utf8");
  const match = /format\?:\s*((?:\s*\|\s*"[a-z-]+")+)\s*;/.exec(source);
  if (!match) throw new Error(`format-Union in ${file} nicht gefunden (erwartet: ein Wert je Zeile, "| \\"name\\"")`);
  return [...match[1]!.matchAll(/"([a-z-]+)"/g)].map((m) => m[1] as string);
}

describe("Formate von Text-Einstellungen: Server und Web gleich", () => {
  const server = Object.keys(FORMAT_VALIDATORS);
  const files = ["apps/web/src/lib/types.ts", "apps/web/src/lib/settings-form.ts"];

  it.each(files)("%s kennt genau die Server-Formate", (file) => {
    const web = webFormats(file);
    const missing = server.filter((f) => !web.includes(f));
    const extra = web.filter((f) => !server.includes(f));
    expect({ file, missing, extra }).toEqual({ file, missing: [], extra: [] });
  });

  it.each(["apps/server/src/settings.ts", ...files])("%s: Einträge alphabetisch", (file) => {
    const list = file === "apps/server/src/settings.ts" ? server : webFormats(file);
    expect(list).toEqual([...list].sort());
  });
});
