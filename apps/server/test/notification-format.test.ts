import { describe, expect, it } from "vitest";
import { buildMessage, digestMessage, foreignText, MAX_FOREIGN_TEXT, redact, withMore } from "../src/notification-format.js";

const ctx = { webPublicUrl: "https://quine.example.org/", secrets: ["tresor-wert-12345"] };
const project = { id: "p1", name: "Projekt" };

describe("keine Geheimnisse in Nachrichten", () => {
  it("Tresorwerte, Token-Muster und Bearer werden zu ***", () => {
    const text = "Fehler mit tresor-wert-12345 und ghp_abcdefghijklmnopqrstuvwx sowie Authorization: Bearer abc123def456ghi und sk-ant-api03-abcdefghij";
    const out = redact(text, ctx.secrets);
    expect(out).not.toMatch(/tresor-wert|ghp_|abc123def456|sk-ant/);
    expect(out).toContain("***");
  });

  it("Zugangsdaten in Adressen und Parametern", () => {
    const out = redact("clone https://user:passwort123@example.org/x.git?token=abcdef123456&a=1", []);
    expect(out).not.toMatch(/passwort123|abcdef123456/);
    expect(out).toContain("a=1");
  });

  it("Titel und Fehlertext der Nachricht sind geschwärzt", () => {
    const m = buildMessage({ event: "run-failed", project: { id: "p1", name: "Proj ghp_abcdefghijklmnopqrstuvwx" }, task: { id: "t1", title: "Titel tresor-wert-12345" }, detail: "Bearer geheimgeheim123 kaputt" }, ctx);
    const all = JSON.stringify(m);
    expect(all).not.toMatch(/ghp_|tresor-wert|geheimgeheim/);
  });

  it("ein Geheimnis wird vor dem Kürzen geschwärzt, nicht halb stehen gelassen", () => {
    const secret = "S".repeat(40);
    const out = foreignText(`${"a".repeat(MAX_FOREIGN_TEXT - 10)}${secret}`, [secret]);
    expect(out).not.toContain("SSSS");
  });
});

describe("fremder Text", () => {
  it("wird auf 200 Zeichen gekürzt", () => {
    const out = foreignText("x".repeat(500), []);
    expect(out.length).toBe(MAX_FOREIGN_TEXT);
    expect(out.endsWith("…")).toBe(true);
    const m = buildMessage({ event: "run-failed", project, task: { id: "t", title: "y".repeat(1000) }, detail: "z".repeat(1000) }, ctx);
    expect(m.text.length).toBeLessThanOrEqual(2 * MAX_FOREIGN_TEXT + 3);
  });

  it("entschärft Erwähnungen, Slack-Markup, HTML, Markdown-Links und Steuerzeichen", () => {
    const out = foreignText("<!channel> @everyone <b>fett</b> [klick](https://böse.example) \u0000\u0007 Zeile1\nZeile2 ‮gedreht", []);
    expect(out).not.toContain("<");
    expect(out).not.toContain(">");
    expect(out).not.toMatch(/@(?!​)/);
    expect(out).not.toContain("](");
    // eslint-disable-next-line no-control-regex
    expect(out).not.toMatch(/[\u0000-\u001F‮]/);
    expect(out).toContain("Zeile1 Zeile2");
  });
});

describe("Inhalt der Nachricht", () => {
  it("nur Titel, Projekt, Ereignis und Link; Link auf die Aufgabe", () => {
    const m = buildMessage({ event: "plan-awaiting", project, task: { id: "t 1", title: "Aufgabe" } }, ctx);
    expect(m).toEqual({ event: "plan-awaiting", projectId: "p1", title: "Plan wartet auf Freigabe · Projekt", text: "Aufgabe", link: "https://quine.example.org/tasks/t%201", taskId: "t 1" });
  });
  it("Worker-Ereignis verlinkt auf die Worker", () => {
    expect(buildMessage({ event: "worker-offline", project, worker: "w1" }, ctx)).toMatchObject({ link: "https://quine.example.org/workers", text: "Worker w1" });
  });
  it("„+N weitere“ und Zusammenfassung", () => {
    const m = buildMessage({ event: "merged", project, task: { id: "t", title: "A" } }, ctx);
    expect(withMore(m, 2).text).toBe("A (+2 weitere)");
    expect(withMore(m, 0)).toBe(m);
    const d = digestMessage("p1", "Projekt", [m, m, { ...m, event: "run-failed" }], [], "https://quine.example.org");
    expect(d.text).toBe("Gemergt: 2; Lauf fehlgeschlagen: 1");
    expect(d.more).toBe(3);
  });
});
