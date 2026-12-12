import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { catalogWithFallback } from "@/i18n/messages";
import { CurrentUserProvider, type CurrentUser } from "@/components/current-user";
import { groupBoard } from "@/lib/board";
import { statusChip, statusLabel } from "@/lib/status";
import type { ClarificationView, TaskView } from "@/lib/types";
import { tDe, tEn } from "./helpers/i18n";

const answerQuestions = vi.fn();
const clarificationAction = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  answerQuestions: (...args: unknown[]) => answerQuestions(...args),
  clarificationAction: (...args: unknown[]) => clarificationAction(...args),
}));

const { answerQuestionsAction, clarificationAction: actionOf } = await import("@/app/actions");
const { ClarificationPanel } = await import("@/components/clarification-panel");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const render = (locale: "de" | "en", user: CurrentUser, child: ReactElement): string =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: catalogWithFallback(locale), children: createElement(CurrentUserProvider, { user, children: child }) }));

const view: ClarificationView = {
  open: true,
  round: { n: 1, askedAt: "2026-12-10T10:00:00.000Z", questions: [{ number: 1, text: "Welche Datenbank? <b>fett</b>", options: ["SQLite", "Postgres"], assumption: "SQLite", requiresHuman: true }] },
  history: [{ round: 1, askedAt: "2026-12-10T10:00:00.000Z", resolution: "open", questions: [], answers: [] }],
  maxRounds: 3,
  unverified: 2,
  canAnswer: true,
};
const done: ClarificationView = {
  open: false,
  history: [{ round: 1, askedAt: "2026-12-10T10:00:00.000Z", resolution: "answers", questions: [{ number: 1, text: "Welche DB?", options: [], assumption: "SQLite", requiresHuman: false }], answers: [{ number: 1, text: "Postgres" }] }],
  maxRounds: 3,
  unverified: 0,
  canAnswer: true,
};
const can: CurrentUser = { actions: { answerQuestions: true } };
const cannot: CurrentUser = { actions: { answerQuestions: false } };
const panel = (v: ClarificationView, status = "waiting-for-info") => createElement(ClarificationPanel, { taskId: "t1", view: v, status });

beforeEach(() => {
  answerQuestions.mockReset();
  clarificationAction.mockReset();
});

describe("Status „Rückfrage“", () => {
  it("heißt auf Deutsch Rückfrage und auf Englisch Question; Chip und Board-Spalte bleiben für waiting-for-info", () => {
    expect(statusLabel("waiting-for-info", tDe)).toBe("Rückfrage");
    expect(statusLabel("waiting-for-info", tEn)).toBe("Question");
    expect(statusChip("waiting-for-info")).toBeDefined();
    const task = { id: "t1", projectId: "p", title: "x", body: "", source: { kind: "chat" }, status: "waiting-for-info", priority: 2, dependsOn: [], createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:00:00.000Z", blockedBy: [] } as TaskView;
    const columns = groupBoard([task]);
    expect(JSON.stringify(columns)).toContain("waiting-for-info");
  });
});

describe("Aufgabenseite: Fragen und Antwortfeld", () => {
  it("Berechtigte sehen Fragen mit Optionen, Annahme, Antwortfeld und beide Knöpfe", () => {
    const html = render("de", can, panel(view));
    expect(html).toContain("Rückfrage");
    expect(html).toContain("Welche Datenbank?");
    expect(html).toContain("SQLite | Postgres");
    expect(html).toContain("Annahme ohne Antwort: SQLite");
    expect(html).toContain('data-testid="clarification-answer-1"');
    expect(html).toContain('data-testid="clarification-send"');
    expect(html).toContain("Mit Annahmen weiter");
    expect(html).toContain("Abbrechen");
    expect(html).toContain("2 Kommentar(e)");
    expect(html).not.toContain("<b>fett</b>"); // reiner Text, kein HTML
  });

  it("ohne Recht: Fragen lesbar, aber kein Antwortfeld und keine Knöpfe", () => {
    for (const user of [cannot, {}]) {
      const html = render("de", user, panel(view));
      expect(html).toContain("Welche Datenbank?");
      expect(html).not.toContain("clarification-answer-1");
      expect(html).not.toContain("clarification-send");
      expect(html).not.toContain("clarification-proceed");
      expect(html).not.toContain("clarification-abort");
      expect(html).toContain("clarification-no-permission");
    }
  });

  it("canAnswer=false vom Server (viewer): Fragen und Hinweistext, kein Antwortfeld, kein Weiter/Abbrechen – auch wenn die Aktion lokal erlaubt scheint", () => {
    for (const lang of ["de", "en"] as const) {
      const html = render(lang, can, panel({ ...view, canAnswer: false }));
      expect(html).toContain("Welche Datenbank?");
      expect(html).not.toContain("clarification-answer-1");
      expect(html).not.toContain("clarification-answer-free");
      expect(html).not.toContain("clarification-send");
      expect(html).not.toContain("clarification-proceed");
      expect(html).not.toContain("clarification-abort");
      expect(html).toContain("clarification-no-permission");
      expect(html).toContain(lang === "de" ? "Du hast nur Leserechte" : "You have read-only access");
    }
  });

  it("canAnswer=true und Recht (member/admin): Antwortfeld und Knöpfe", () => {
    const html = render("de", can, panel({ ...view, canAnswer: true }));
    expect(html).toContain("clarification-answer-1");
    expect(html).toContain("clarification-proceed");
    expect(html).toContain("clarification-abort");
    expect(html).not.toContain("clarification-no-permission");
  });

  it("Hinweis auf ignorierte Kommentare des eigenen Kontos nur bei ownIgnored > 0, mit Verweis auf tickets.sharedAccount", () => {
    expect(render("de", can, panel(view))).not.toContain("tickets.sharedAccount");
    const de = render("de", can, panel({ ...view, ownIgnored: 1 }));
    expect(de).toContain("1 Kommentar(e) vom eigenen Konto ignoriert");
    expect(de).toContain("tickets.sharedAccount");
    expect(render("en", can, panel({ ...view, ownIgnored: 2 }))).toContain("2 comment(s) from the own account ignored");
  });

  it("englische Texte", () => {
    const html = render("en", can, panel(view));
    expect(html).toContain("Continue with assumptions");
    expect(html).toContain("Assumption without an answer: SQLite");
  });

  it("nach der Antwort (Aufgabe nicht mehr in Rückfrage): kein Formular, aber der Verlauf mit Antwort", () => {
    const html = render("de", can, panel(done, "planning"));
    expect(html).not.toContain("clarification-form");
    expect(html).toContain('data-testid="clarification-history"');
    expect(html).toContain("Antwort: Postgres");
    expect(html).toContain("beantwortet");
  });
});

describe("Aktionen der Aufgabenseite", () => {
  it("answerQuestionsAction: sammelt answer-<n> und answer-free, übergeht leere; ohne Antwort eine Meldung, kein Aufruf", async () => {
    answerQuestions.mockResolvedValue({});
    const r = await answerQuestionsAction(undefined, form({ taskId: "t1", "answer-1": "Postgres", "answer-2": "  ", "answer-free": "Danke" }));
    expect(r.ok).toBe(true);
    expect(answerQuestions).toHaveBeenCalledWith("t1", [
      { number: 1, text: "Postgres" },
      { number: null, text: "Danke" },
    ]);
    answerQuestions.mockClear();
    const none = await answerQuestionsAction(undefined, form({ taskId: "t1", "answer-1": " " }));
    expect(none.ok).toBe(false);
    expect(answerQuestions).not.toHaveBeenCalled();
  });

  it("clarificationAction: nur proceed und abort", async () => {
    clarificationAction.mockResolvedValue({});
    expect((await actionOf(undefined, form({ taskId: "t1", action: "proceed" }))).ok).toBe(true);
    expect((await actionOf(undefined, form({ taskId: "t1", action: "abort" }))).ok).toBe(true);
    expect((await actionOf(undefined, form({ taskId: "t1", action: "delete" }))).ok).toBe(false);
    expect(clarificationAction.mock.calls.map((c) => c[1])).toEqual(["proceed", "abort"]);
  });
});

describe("Modus auto: automatische Antworten (Entscheidung 0034 B)", () => {
  const auto = { confidence: 85, sources: ["SPEC.md", "docs/decisions/0034.md"], reason: "steht <b>in</b> der SPEC" };
  const q = (number: number, text: string) => ({ number, text, options: [], assumption: "A", requiresHuman: false });
  const fallback: ClarificationView = {
    open: true,
    round: { n: 1, askedAt: "2026-12-10T10:00:00.000Z", questions: [q(1, "Erste Frage"), q(2, "Zweite Frage")], suggestions: [{ number: 2, text: "Vielleicht ja", auto: { confidence: 40, sources: [], reason: "" } }] },
    history: [{ round: 1, askedAt: "2026-12-10T10:00:00.000Z", resolution: "open", questions: [q(1, "Erste Frage"), q(2, "Zweite Frage")], answers: [{ number: 1, text: "Ja, SQLite", auto }] }],
    maxRounds: 3,
    unverified: 0,
    canAnswer: true,
  };

  it("Rückfall: automatisch beantwortete Frage mit Sicherheit, Quellen und Begründung ohne Antwortfeld; offene Frage mit Vorschlag und Antwortfeld", () => {
    for (const lang of ["de", "en"] as const) {
      const html = render(lang, can, panel(fallback));
      expect(html).toContain(lang === "de" ? "Beantwortet durch Quine (Sicherheit 85): Ja, SQLite" : "Answered by Quine (confidence 85): Ja, SQLite");
      expect(html).toContain("SPEC.md, docs/decisions/0034.md");
      expect(html).not.toContain("<b>in</b>");
      expect(html).not.toContain('data-testid="clarification-answer-1"');
      expect(html).toContain('data-testid="clarification-answer-2"');
      expect(html).toContain(lang === "de" ? "zu unsicher (Sicherheit 40): Vielleicht ja" : "too uncertain (confidence 40): Vielleicht ja");
    }
  });

  it("Verlauf: automatische Antwort mit Sicherheit; während der Beantwortung ein Hinweis statt Fragen", () => {
    const done: ClarificationView = { open: false, history: [{ round: 1, askedAt: "2026-12-10T10:00:00.000Z", resolution: "answers", questions: [q(1, "Erste Frage")], answers: [{ number: 1, text: "Ja", auto }] }], maxRounds: 3, unverified: 0, canAnswer: true };
    expect(render("de", can, panel(done, "planning"))).toContain("Automatisch beantwortet, Sicherheit 85");
    const answering: ClarificationView = { open: false, answering: true, history: [{ round: 1, askedAt: "2026-12-10T10:00:00.000Z", resolution: "open", questions: [q(1, "Erste Frage")], answers: [] }], maxRounds: 3, unverified: 0, canAnswer: true };
    expect(render("de", can, panel(answering, "planning"))).toContain('data-testid="clarification-answering"');
    expect(render("en", can, panel(answering, "planning"))).toContain("An agent is answering");
  });
});
