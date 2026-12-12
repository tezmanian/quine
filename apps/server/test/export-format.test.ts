import { describe, expect, it } from "vitest";
import { EXPORT_FORMAT, EXPORT_VERSION, MAX_EXPORT_BYTES, exportFileSchema, exportRequest, importRequest } from "../src/transfer/format.js";

const valid = () => ({
  format: "quine-export",
  version: 1,
  exportedAt: "2026-12-08T10:00:00.000Z",
  source: { quineVersion: "0.1.0" },
  included: ["projects", "tasks", "users"],
  users: [{ id: "u1", displayName: "Ada", role: "admin", disabled: false, createdAt: "2026-12-01T00:00:00.000Z", identities: [{ provider: "github", subject: "1", login: "ada" }] }],
  projects: [
    {
      project: { id: "p1", name: "P", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake", automation: "suggest", intakeLabel: "quine", maxParallelRuns: 2 },
      settings: { "agent.timeoutMs": 60000 },
      tasks: [
        {
          task: { id: "t1", projectId: "p1", title: "T", body: "", source: { kind: "api" }, status: "new", priority: 1, dependsOn: [], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
          plans: [],
          runs: [],
          state: {},
        },
      ],
    },
  ],
});

describe("Exportformat", () => {
  it("Konstanten", () => {
    expect(EXPORT_FORMAT).toBe("quine-export");
    expect(EXPORT_VERSION).toBe(1);
    expect(MAX_EXPORT_BYTES).toBe(200 * 1024 * 1024);
  });

  it("akzeptiert eine gültige Datei", () => {
    expect(exportFileSchema.safeParse(valid()).success).toBe(true);
  });

  it("akzeptiert Auswahl-Einstellungen als Text (review.changes = auto)", () => {
    const file = valid();
    (file.projects[0]!.settings as Record<string, string | number>) = { "review.changes": "auto", "agent.timeoutMs": 60000 };
    expect(exportFileSchema.safeParse(file).success).toBe(true);
  });

  it("lehnt eine unbekannte Version mit klarer Meldung ab", () => {
    const r = exportFileSchema.safeParse({ ...valid(), version: 2 });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("Unbekannte Version 2");
  });

  it("lehnt ein fehlendes oder falsches format ab", () => {
    const { format: _format, ...without } = valid();
    expect(exportFileSchema.safeParse(without).success).toBe(false);
    const wrong = exportFileSchema.safeParse({ ...valid(), format: "etwas-anderes" });
    expect(wrong.success).toBe(false);
    expect(JSON.stringify(wrong.error?.issues)).toContain("Keine Quine-Exportdatei");
  });

  it("lehnt unbekannte Felder bei Benutzern ab (Passwort-Hash, Sitzung)", () => {
    for (const extra of [{ passwordHash: "x" }, { tokenHash: "y" }, { sessions: [] }]) {
      const file = valid();
      Object.assign(file.users[0] as object, extra);
      expect(exportFileSchema.safeParse(file).success, JSON.stringify(extra)).toBe(false);
    }
    const file = valid();
    Object.assign(file.users[0]?.identities[0] as object, { passwordHash: "x" });
    expect(exportFileSchema.safeParse(file).success).toBe(false);
  });
});

describe("Auswahl (exportRequest)", () => {
  it("akzeptiert jede Auswahl einzeln und kombiniert", () => {
    for (const body of [{ projects: [{ id: "p" }] }, { global: true }, { plugins: true }, { users: true }, { projects: [{ id: "p", tasks: true, events: true }], global: true, plugins: true, users: true }]) {
      expect(exportRequest.safeParse(body).success, JSON.stringify(body)).toBe(true);
    }
  });

  it("lehnt leere Auswahl, Ereignisse ohne Aufgaben, Aufgaben ohne Projekt und doppelte Projekte ab", () => {
    for (const body of [{}, { projects: [] }, { global: false }, { projects: [{ id: "p", events: true }] }, { projects: [{ id: "p", tasks: false, events: true }] }, { tasks: true }, { projects: [{ id: "p" }, { id: "p" }] }]) {
      expect(exportRequest.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe("Exportformat: Zustand des Review-Agents und Import-Entscheidungen", () => {
  it("state.reviewAgent ist optional: alte Dateien ohne das Feld bleiben gültig, das Feld wird geprüft", () => {
    const file = valid();
    expect(exportFileSchema.safeParse(file).success).toBe(true);
    const task = file.projects[0]?.tasks?.[0];
    if (!task) throw new Error("fehlt");
    Object.assign(task.state, { reviewAgent: { reviewed: ["a"], gated: [], gateRequests: 1, results: {} } });
    expect(exportFileSchema.safeParse(file).success).toBe(true);
    Object.assign(task.state, { reviewAgent: { reviewed: "a" } });
    expect(exportFileSchema.safeParse(file).success).toBe(false);
    // Entscheidung 0027 C: neue Felder mit Standardwerten, alte Dateien (ohne fixRounds/fixed) bleiben gültig
    Object.assign(task.state, { reviewAgent: { reviewed: ["a"], gated: [], gateRequests: 1, results: {} } });
    const parsed = exportFileSchema.parse(file).projects[0]?.tasks?.[0]?.state.reviewAgent;
    expect(parsed).toMatchObject({ fixRounds: 0, fixed: [] });
    Object.assign(task.state, { reviewAgent: { reviewed: [], gated: [], gateRequests: 0, fixRounds: 2, fixed: ["a"], results: {} } });
    expect(exportFileSchema.safeParse(file).success).toBe(true);
  });

  it("Entscheidung 0028: ignoredDependencies, ignoredLog, ticketDone und planDone sind optional (ältere Dateien) und werden geprüft", () => {
    const file = valid();
    const task = file.projects[0]?.tasks?.[0];
    if (!task) throw new Error("fehlt");
    Object.assign(task.task, { ignoredDependencies: ["11111111-1111-7111-8111-111111111111"] });
    Object.assign(task.state, { ignoredLog: [{ dependencyId: "11111111-1111-7111-8111-111111111111", by: "ada", at: "2026-12-08T09:45:00.000Z" }] });
    expect(exportFileSchema.safeParse(file).success).toBe(true);
    Object.assign(task.state, { ignoredLog: [{ dependencyId: "x" }] });
    expect(exportFileSchema.safeParse(file).success).toBe(false);
  });

  it("importRequest: Muster der importId, Standardwerte „nein“, strenge Felder", () => {
    const id = "a".repeat(32);
    expect(importRequest.parse({ importId: id })).toEqual({ importId: id, decisions: { projects: {}, global: false, plugins: false, users: {}, skills: {} } });
    expect(importRequest.parse({ importId: id, decisions: { projects: { p: "uebernehmen" }, users: { u: { create: true } } } }).decisions.users["u"]).toEqual({ create: true, role: false });
    for (const bad of [{ importId: "../etc" }, { importId: id.toUpperCase() }, { importId: id, decisions: { projects: { p: "ja" } } }, { importId: id, decisions: { extra: 1 } }, { importId: id, extra: 1 }, {}]) {
      expect(importRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("Klärung im Modus auto: Zustand, Sicherheit, Quellen und Begründung überstehen die Prüfung; ältere Runden bleiben gültig", () => {
    const answer = { number: 1, text: "SQLite", by: "quine:answerer", via: "auto", at: "2026-12-01T00:05:00.000Z", confidence: 85, sources: ["SPEC.md"], reason: "steht in der SPEC" };
    const auto = {
      resumeFrom: "planning",
      rounds: [
        {
          n: 1,
          askedAt: "2026-12-01T00:00:00.000Z",
          clockStart: "2026-12-01T00:00:00.000Z",
          questions: [{ number: 1, text: "Welche DB?", options: [], assumption: "SQLite", requiresHuman: false }],
          answers: [answer],
          state: "answered",
        },
        { n: 2, askedAt: "2026-12-01T01:00:00.000Z", clockStart: "2026-12-01T01:00:00.000Z", questions: [], answers: [], state: "auto", auto: { agents: [{ id: "answerer", state: "pending" }] } },
      ],
    };
    const legacy = { resumeFrom: "triage", rounds: [{ n: 1, askedAt: "a", clockStart: "a", questions: [], answers: [{ number: null, text: "x", by: "u", via: "web", at: "a" }], state: "answered" }] };
    const bad = { ...auto, rounds: [{ ...auto.rounds[0]!, answers: [{ ...answer, confidence: 101 }] }] };
    for (const [clarifications, expected] of [[auto, true], [legacy, true], [bad, false]] as const) {
      const file = valid();
      (file.projects[0]!.tasks[0]!.state as Record<string, unknown>) = { clarifications };
      const r = exportFileSchema.safeParse(JSON.parse(JSON.stringify(file)));
      expect(r.success).toBe(expected);
      if (r.success && clarifications === auto) {
        const rounds = r.data.projects![0]!.tasks![0]!.state.clarifications!.rounds;
        expect(rounds[0]!.answers[0]).toMatchObject({ via: "auto", confidence: 85, sources: ["SPEC.md"], reason: "steht in der SPEC" });
        expect(rounds[1]!.state).toBe("auto");
      }
    }
  });
});
