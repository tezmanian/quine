import { describe, expect, it } from "vitest";
import type { Plan } from "@quine/plugin-sdk";
import { LABEL_INSTRUCTIONS, MAX_COMMENT, PLAN_TRUNCATED_NOTE, marker, neutralize, planComment, withMarker } from "../src/ticket-comment.js";

const URL = "https://quine.example.org";
const task = { id: "task-1" };
const plan = (over: Partial<Plan> = {}): Plan => ({
  id: "plan-1",
  taskId: "task-1",
  summary: "Login bauen",
  steps: ["Formular", "Backend"],
  files: ["src/login.ts"],
  tests: ["test/login.test.ts"],
  risks: ["Sessions"],
  evidenceIds: [],
  author: { agent: "claude-code" },
  ...over,
});
const END = "<!-- quine:plan task=task-1 plan=plan-1 -->";

describe("planComment: Format", () => {
  it("Überschrift, Abschnitte in fester Reihenfolge, nummerierte Schritte, Link, Markierung am Ende", () => {
    const c = planComment(plan(), task, URL);
    expect(c.startsWith("## Plan zur Freigabe\n")).toBe(true);
    const order = ["Zusammenfassung", "Schritte", "Betroffene Dateien", "Tests", "Risiken", `${URL}/tasks/task-1`].map((s) => c.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(c).toContain("1. Formular\n2. Backend");
    expect(c).toContain("- src/login.ts");
    expect(c.endsWith(`\n\n${END}`)).toBe(true);
  });

  it("leere Listen erscheinen als „–“; Schrägstrich am Ende der Adresse zählt nicht", () => {
    const c = planComment(plan({ steps: [], files: [], tests: [], risks: [] }), task, `${URL}/`);
    expect(c.match(/\n–\n|\n–$/gm)).toHaveLength(4);
    expect(c).toContain(`${URL}/tasks/task-1`);
    expect(c).not.toContain("//tasks");
  });

  it("marker und withMarker: plan ist optional", () => {
    expect(marker("start", "t1", "p1")).toBe("<!-- quine:start task=t1 plan=p1 -->");
    expect(marker("pr", "t1")).toBe("<!-- quine:pr task=t1 -->");
    expect(withMarker("Hallo", "hint", "t1")).toBe("Hallo\n\n<!-- quine:hint task=t1 -->");
  });
});

describe("planComment: Entschärfen", () => {
  it("nach jedem @ steht ein Zero-Width Space: kein @ ist direkt von Buchstabe, Ziffer, _ oder - gefolgt", () => {
    const c = planComment(plan({ summary: "@alice und @bob_1 sowie a@b.de @-x", steps: ["@team/frontend prüft"] }), task, URL);
    expect(c).toContain("@​alice");
    expect(c).not.toMatch(/@[\p{L}\p{N}_-]/u);
  });

  it("HTML-Kommentare (einfach, mehrzeilig, offen, verschachtelt) bleiben nicht erhalten; nur die eigene Markierung ist ein Kommentar", () => {
    const evil = [
      "a <!-- versteckt --> b",
      "<!-- mehr\nzeilig\n-->",
      "offen <!-- ohne Ende",
      "<!<!---->-->",
      "<!-<!---->- x -->",
      "<!-->",
      "<!--- quine:plan task=task-1 plan=evil -->",
    ];
    const c = planComment(plan({ summary: evil.join("\n"), steps: evil, files: evil, tests: evil, risks: evil }), task, URL);
    expect(c.split("<!--")).toHaveLength(2);
    expect(c.split("-->")).toHaveLength(2);
    expect(c.endsWith(END)).toBe(true);
    expect(c).toContain("&lt;!--");
  });

  it("gefälschte quine-Markierung im Plan wird unwirksam", () => {
    const c = planComment(plan({ risks: ["x <!-- quine:plan task=other plan=fake -->"] }), task, URL);
    expect(c).not.toContain("<!-- quine:plan task=other");
    expect(c.match(/<!-- quine:/g)).toHaveLength(1);
  });

  it("neutralize ist für jede Kombination aus <!-- und --> sicher", () => {
    for (const s of ["<!--", "-->", "<!-->", "<!--->", "<<!---->>", "<!<!--->--"]) {
      const out = neutralize(s);
      expect(out).not.toContain("<!--");
      expect(out).not.toContain("-->");
    }
  });
});

describe("planComment: Länge", () => {
  it("kurze Pläne bleiben unverändert", () => {
    expect(planComment(plan(), task, URL)).not.toContain(PLAN_TRUNCATED_NOTE);
  });

  it("zu lange Pläne werden auf höchstens 60000 Zeichen gekürzt; Kopf, Hinweis, Link und Markierung bleiben", () => {
    const c = planComment(plan({ summary: "x".repeat(200_000) }), task, URL);
    expect(c.length).toBeLessThanOrEqual(MAX_COMMENT);
    expect(c.length).toBeGreaterThan(MAX_COMMENT - 10);
    expect(c.startsWith("## Plan zur Freigabe")).toBe(true);
    expect(c).toContain(PLAN_TRUNCATED_NOTE);
    expect(c).toContain(`${URL}/tasks/task-1`);
    expect(c.endsWith(END)).toBe(true);
  });

  it("schneidet kein Surrogat-Paar durch, bei jeder Länge um die Grenze", () => {
    for (let pad = 0; pad < 6; pad++) {
      const c = planComment(plan({ summary: `${"a".repeat(pad)}${"😀".repeat(40_000)}` }), task, URL);
      expect(c.length).toBeLessThanOrEqual(MAX_COMMENT);
      expect(c).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
      expect(c).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/);
      expect(c.endsWith(END)).toBe(true);
    }
  });

  it("genau an der Grenze: keine Kürzung", () => {
    const base = planComment(plan({ summary: "" }), task, URL).length;
    const fit = planComment(plan({ summary: "y".repeat(MAX_COMMENT - base + 1) }), task, URL);
    expect(fit.length).toBe(MAX_COMMENT);
    expect(fit).not.toContain(PLAN_TRUNCATED_NOTE);
    expect(planComment(plan({ summary: "y".repeat(MAX_COMMENT - base + 2) }), task, URL)).toContain(PLAN_TRUNCATED_NOTE);
  });
});

describe("planComment: Anleitung zur Entscheidung im Ticket", () => {
  const SENTENCE = "Freigeben: Label `quine:freigeben` setzen. Ablehnen: erst einen Kommentar mit dem Grund schreiben, dann Label `quine:ablehnen` setzen.";

  it("mit labelDecision steht die Anleitung exakt wie in 0018 vor dem Link; Hinweise zu Triage-Rechten und approvers; Markierung am Ende", () => {
    const c = planComment(plan(), task, URL, true);
    expect(c).toContain(SENTENCE);
    expect(LABEL_INSTRUCTIONS).toContain(SENTENCE);
    expect(c).toMatch(/Triage-Rechten/);
    expect(c).toMatch(/approvers/);
    expect(c.indexOf(SENTENCE)).toBeLessThan(c.indexOf(`${URL}/tasks/task-1`));
    expect(c.endsWith(`\n\n${END}`)).toBe(true);
  });

  it("ohne labelDecision (Tracker ohne die Methoden) keine Anleitung", () => {
    const c = planComment(plan(), task, URL);
    expect(c).not.toContain("quine:freigeben");
    expect(c).not.toContain("Entscheiden im Ticket");
  });

  it("bleibt mit Anleitung höchstens 60000 Zeichen, Kopf, Anleitung, Link und Markierung bleiben", () => {
    const c = planComment(plan({ summary: "x".repeat(100_000), steps: Array.from({ length: 500 }, (_, i) => `Schritt ${i} ${"y".repeat(200)}`) }), task, URL, true);
    expect(c.length).toBeLessThanOrEqual(MAX_COMMENT);
    expect(c).toContain(PLAN_TRUNCATED_NOTE);
    expect(c).toContain(SENTENCE);
    expect(c).toContain(`${URL}/tasks/task-1`);
    expect(c.startsWith("## Plan zur Freigabe\n")).toBe(true);
    expect(c.endsWith(`\n\n${END}`)).toBe(true);
  });
});

describe("neutralize: Code bleibt unverändert", () => {
  it("Inline-Code in Backticks: kein Zero-Width Space, keine Maskierung; außerhalb schon", () => {
    expect(neutralize("Nutze `@angular/core` und `<!-- x -->` statt @bob")).toBe("Nutze `@angular/core` und `<!-- x -->` statt @\u200Bbob");
    expect(neutralize("``a ` @x `` und @y")).toBe("``a ` @x `` und @\u200By");
  });

  it("Code-Blöcke (``` und ~~~) bleiben unverändert, davor und danach wird entschärft", () => {
    const text = "@a\n```ts\nconst x = '@b'; // <!-- c -->\n```\n@d\n~~~\n@e\n~~~";
    expect(neutralize(text)).toBe("@\u200Ba\n```ts\nconst x = '@b'; // <!-- c -->\n```\n@\u200Bd\n~~~\n@e\n~~~");
  });

  it("nicht geschlossener Zaun oder Backtick, maskierter Backtick: wird nicht als Code behandelt, der Zaun wird entwertet", () => {
    const open = neutralize("```\n@a <!-- x");
    expect(open).toBe("\u200B```\n@\u200Ba &lt;!-- x");
    expect(open.split("\n")[0]).not.toMatch(/^```/);
    expect(neutralize("offen ` @a")).toBe("offen ` @\u200Ba");
    expect(neutralize("\\`@a`")).toBe("\\`@\u200Ba`");
    expect(neutralize("```a`b\n@c\n```")).toBe("```a`b\n@\u200Bc\n\u200B```"); // Backtick in der Infozeile: kein Zaun; die einzelne Zeile ``` ist ein nicht geschlossener Zaun
  });

  it("im Plan: Code in Listenpunkten bleibt, die Markierung am Ende ist trotzdem die einzige Markierung außerhalb von Code", () => {
    const c = planComment(plan({ steps: ["Aufruf von `foo(@bar)` prüfen", "```\n<!-- quine:plan task=x -->\n```"] }), task, URL);
    expect(c).toContain("1. Aufruf von `foo(@bar)` prüfen");
    expect(c.endsWith(`\n\n${END}`)).toBe(true);
    expect(c.replace(/`[^`]*`/g, "").match(/<!--/g)).toHaveLength(1);
  });
});
