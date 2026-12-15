import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { CI_HELD_PREFIX, parseCiHeldLine, summarizeCiHeld } from "@/lib/ci-held";

const msg = (text: string): AgentEvent => ({ type: "message", text });
const worker = (files: string) => `CI-Dateien zurückgehalten: ${files}. Der Vorschlag steht im Pull Request bzw. am Ticket; ein Mensch übernimmt ihn.`;

describe("parseCiHeldLine", () => {
  it("liest die Dateiliste ohne Schlusssatz", () => {
    expect(parseCiHeldLine(msg(worker(".github/workflows/ci.yml, .gitlab-ci.yml")))).toEqual({ files: ".github/workflows/ci.yml, .gitlab-ci.yml" });
  });

  it("behält die Kürzung „… (N Dateien)“ des Workers", () => {
    expect(parseCiHeldLine(msg(worker("a.yml, b.yml, c.yml, d.yml, e.yml, … (9 Dateien)")))?.files).toBe("a.yml, b.yml, c.yml, d.yml, e.yml, … (9 Dateien)");
  });

  it("kürzt überlange Texte und lässt Markup Text bleiben", () => {
    const r = parseCiHeldLine(msg(`${CI_HELD_PREFIX} <b>${"x".repeat(500)}`));
    expect(r?.files.length).toBe(300);
    expect(r?.files.startsWith("<b>")).toBe(true);
  });

  it("andere Ereignisse und Texte ohne Präfix werden ignoriert", () => {
    expect(parseCiHeldLine(msg("CI-Dateien zurückgehalten"))).toBeUndefined();
    expect(parseCiHeldLine(msg("Prüfung vor dem Push: grün"))).toBeUndefined();
    expect(parseCiHeldLine({ type: "file_change", path: "a.yml" })).toBeUndefined();
  });
});

describe("summarizeCiHeld", () => {
  it("liefert die Meldungen mit Zeitpunkt", () => {
    const entries = [msg("x"), msg(worker("a.yml"))].map((event, i) => ({ at: `2026-12-09T10:00:0${i}.000Z`, seq: i + 1, event }));
    expect(summarizeCiHeld(entries)).toEqual([{ files: "a.yml", at: "2026-12-09T10:00:01.000Z" }]);
  });
});
