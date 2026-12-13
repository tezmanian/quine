import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getCatalog } from "@/i18n/messages";

const read = (p: string): string => readFileSync(new URL(`../src/app/(app)/${p}`, import.meta.url), "utf8");

describe("Typ-Chip (Ticket-Typ an der Aufgabe)", () => {
  it("Text für den Tooltip in de und en mit Platzhalter", () => {
    for (const lang of ["de", "en"] as const) {
      const text = (getCatalog(lang) as Record<string, string>)["board.kindTitle"];
      expect(text).toContain("{kind}");
    }
  });
  it("Board-Karte und Aufgabenseite zeigen den Chip nur mit Typ", () => {
    expect(read("board/page.tsx")).toMatch(/task\.kind && \([\s\S]{0,300}data-testid="task-kind-chip"/);
    expect(read("tasks/[id]/page.tsx")).toMatch(/task\.kind && \([\s\S]{0,300}data-testid="task-kind"/);
  });
});
