import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { UPDATE_COMMANDS } from "../src/update-check.js";

const doc = readFileSync(resolve(__dirname, "../../../docs/betrieb.md"), "utf8");

function updateSection(): string {
  const start = doc.indexOf("## 3. Update");
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + 1);
  const next = rest.search(/\n## /);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("UPDATE_COMMANDS gegen docs/betrieb.md Abschnitt 3", () => {
  it("Einzelschritte entsprechen dem Befehlsblock", () => {
    const m = /```bash\n([\s\S]*?)```/.exec(updateSection());
    expect(m).not.toBeNull();
    const docLines = (m?.[1] ?? "")
      .split("\n")
      .map((l) => l.replace(/\s+#.*$/, "").trim())
      .filter((l) => l !== "" && !l.startsWith("#") && l !== "cd /opt/quine");
    const idx = UPDATE_COMMANDS.findIndex((c) => c.startsWith("#"));
    expect(idx).toBe(1);
    expect(UPDATE_COMMANDS.slice(idx + 1)).toEqual(docLines);
  });

  it("empfohlener Weg ist deploy/update.sh und in der Doku genannt", () => {
    expect(UPDATE_COMMANDS[0]).toBe("deploy/update.sh");
    expect(updateSection()).toContain("deploy/update.sh");
  });
});
