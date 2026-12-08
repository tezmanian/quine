import { describe, expect, it } from "vitest";
import {
  MAX_UPLOAD_BYTES,
  classifyWarnings,
  defaultDecisions,
  emptySelection,
  exportErrorCode,
  exportErrorMessage,
  formatBytes,
  fromFormFields,
  isEmptySelection,
  projectOptions,
  selectAll,
  selectNone,
  setEvents,
  setProject,
  setProjectChoice,
  setTasks,
  setUserChoice,
  summarize,
  toExportRequest,
  toFormFields,
  toImportDecisions,
  transferErrorMessage,
  userOptions,
} from "@/lib/transfer";
import type { ImportPreview, PreviewProject } from "@/lib/types";

const proj = (id: string, state: PreviewProject["state"]): PreviewProject => ({
  id, name: id, repoUrl: `https://github.com/a/${id}`, state, tasks: 1, newTasks: 1, plans: 0, runs: 0, eventLines: 0, patches: 0, settings: 0, missingPlugins: [],
});
const preview = (over: Partial<ImportPreview> = {}): ImportPreview => ({
  importId: "a".repeat(32),
  expiresAt: "2026-12-08T10:00:00Z",
  file: { exportedAt: "2026-12-08T09:00:00Z", quineVersion: "1", included: [], packedBytes: 10 },
  projects: [proj("neu", "new"), proj("alt", "existing"), proj("kon", "conflict")],
  warnings: [],
  ...over,
});

describe("Auswahl des Exports", () => {
  const base = emptySelection(["p1", "p2"]);
  it("nichts ausgewählt", () => {
    expect(isEmptySelection(base)).toBe(true);
    expect(isEmptySelection({ ...base, users: true })).toBe(false);
    expect(isEmptySelection(setProject(base, "p1", true))).toBe(false);
  });
  it("Ereignisse brauchen Aufgaben: Anwählen wählt mit, Abwählen von Aufgaben nimmt Ereignisse mit", () => {
    const e = setEvents(base, "p1", true);
    expect(e.projects["p1"]).toEqual({ selected: true, tasks: true, events: true });
    expect(setTasks(e, "p1", false).projects["p1"]).toEqual({ selected: true, tasks: false, events: false });
    expect(setEvents(e, "p1", false).projects["p1"]).toEqual({ selected: true, tasks: true, events: false });
    expect(setTasks(base, "p2", true).projects["p2"]?.selected).toBe(true);
  });
  it("Projekt abwählen setzt die Unterhaken zurück", () => {
    const s = setProject(setEvents(base, "p1", true), "p1", false);
    expect(s.projects["p1"]).toEqual({ selected: false, tasks: false, events: false });
  });
  it("Alle und Keine", () => {
    const all = selectAll(base);
    expect(toExportRequest(all)).toEqual({ projects: [{ id: "p1", tasks: true, events: true }, { id: "p2", tasks: true, events: true }], global: true, plugins: true, users: true });
    expect(isEmptySelection(selectNone(all))).toBe(true);
  });
  it("Anfrage enthält nie Ereignisse ohne Aufgaben", () => {
    const bad = { ...base, projects: { p1: { selected: true, tasks: false, events: true } } };
    expect(toExportRequest(bad).projects).toEqual([{ id: "p1", tasks: false, events: false }]);
  });
  it("Formularfelder und zurück", () => {
    const s = { ...setEvents(base, "p1", true), global: true, users: true };
    const fields = toFormFields(s);
    expect(fields).toEqual([["project", "p1"], ["tasks", "p1"], ["events", "p1"], ["global", "on"], ["users", "on"]]);
    expect(fromFormFields(fields)).toEqual({ ok: true, request: toExportRequest(s) });
  });
  it("lehnt Ungültiges ab: nichts gewählt, unbekannte Felder, doppelte Werte, fremde Werte, Dateien", () => {
    expect(fromFormFields([])).toEqual({ ok: false, code: "nothing_selected" });
    expect(fromFormFields([["tasks", "p1"]])).toEqual({ ok: false, code: "nothing_selected" });
    expect(fromFormFields([["project", "p1"], ["evil", "x"]])).toEqual({ ok: false, code: "invalid_form" });
    expect(fromFormFields([["project", "p1"], ["project", "p1"]])).toEqual({ ok: false, code: "invalid_form" });
    expect(fromFormFields([["global", "on"], ["global", "on"]])).toEqual({ ok: false, code: "invalid_form" });
    expect(fromFormFields([["global", "yes"]])).toEqual({ ok: false, code: "invalid_form" });
    expect(fromFormFields([["project", ""]])).toEqual({ ok: false, code: "invalid_form" });
    expect(fromFormFields([["project", new Blob(["x"])]])).toEqual({ ok: false, code: "invalid_form" });
  });
  it("Unterhaken ohne gewähltes Projekt oder Ereignisse ohne Aufgaben zählen nicht", () => {
    expect(fromFormFields([["project", "p1"], ["tasks", "p2"], ["events", "p1"]])).toEqual({ ok: true, request: { projects: [{ id: "p1", tasks: false, events: false }], global: false, plugins: false, users: false } });
  });
});

describe("Standardentscheidungen und Optionen", () => {
  const users = { authActive: true, items: [
    { id: "u1", displayName: "A", role: "member", state: "new" as const, roleDiffers: false },
    { id: "u2", displayName: "B", role: "admin", state: "existing" as const, roleDiffers: true },
    { id: "u3", displayName: "C", role: "admin", state: "conflict" as const, roleDiffers: false },
  ] };
  it("neu → übernehmen, existiert/Konflikt → überspringen, global/plugins nein, Benutzer neu → anlegen", () => {
    const d = defaultDecisions(preview({ users }));
    expect(d.projects).toEqual({ neu: "uebernehmen", alt: "ueberspringen", kon: "ueberspringen" });
    expect(d.global).toBe(false);
    expect(d.plugins).toBe(false);
    expect(d.users).toEqual({ u1: "anlegen", u2: "ueberspringen", u3: "ueberspringen" });
  });
  it("ohne auth-Plugin wird kein Benutzer angelegt", () => {
    const p = preview({ users: { ...users, authActive: false } });
    expect(defaultDecisions(p).users["u1"]).toBe("ueberspringen");
    expect(toImportDecisions(p, { ...defaultDecisions(p), users: { u1: "anlegen" } }).users).toEqual({});
  });
  it("zulässige Optionen: Konflikt nie übernehmbar, Überschreiben nur bei vorhandenen", () => {
    expect(projectOptions("new")).toEqual(["uebernehmen", "ueberspringen"]);
    expect(projectOptions("existing")).toEqual(["ueberspringen", "einstellungen-ueberschreiben"]);
    expect(projectOptions("conflict")).toEqual(["ueberspringen"]);
    expect(userOptions("conflict")).toEqual(["ueberspringen"]);
    expect(userOptions("existing")).toEqual(["ueberspringen", "rolle"]);
  });
  it("Unzulässige Wahl bleibt wirkungslos", () => {
    const p = preview({ users });
    const d = defaultDecisions(p);
    expect(setProjectChoice(d, p, "kon", "uebernehmen")).toBe(d);
    expect(setProjectChoice(d, p, "neu", "einstellungen-ueberschreiben")).toBe(d);
    expect(setProjectChoice(d, p, "alt", "einstellungen-ueberschreiben").projects["alt"]).toBe("einstellungen-ueberschreiben");
    expect(setUserChoice(d, p, "u3", "anlegen")).toBe(d);
    expect(setUserChoice(d, p, "u2", "rolle").users["u2"]).toBe("rolle");
  });
});

describe("Umwandlung in importDecisions und Zusammenfassung", () => {
  const users = { authActive: true, items: [
    { id: "u1", displayName: "A", role: "member", state: "new" as const, roleDiffers: false },
    { id: "u2", displayName: "B", role: "admin", state: "existing" as const, roleDiffers: true },
  ] };
  const p = preview({ users, global: { differences: [], onlyHere: [] }, plugins: [] });
  it("nur zulässige Werte, fehlende gelten als überspringen", () => {
    const d = toImportDecisions(p, { projects: { neu: "uebernehmen", alt: "einstellungen-ueberschreiben", kon: "uebernehmen" }, global: true, plugins: false, users: { u2: "rolle" } });
    expect(d).toEqual({
      projects: { neu: "uebernehmen", alt: "einstellungen-ueberschreiben", kon: "ueberspringen" },
      global: true,
      plugins: false,
      users: { u1: { create: false, role: false }, u2: { create: false, role: true } },
    });
    const none = toImportDecisions(p, { projects: {}, global: false, plugins: false, users: {} });
    expect(Object.values(none.projects).every((v) => v === "ueberspringen")).toBe(true);
  });
  it("global/plugins nur, wenn die Datei sie enthält", () => {
    const q = preview();
    expect(toImportDecisions(q, { projects: {}, global: true, plugins: true, users: {} })).toMatchObject({ global: false, plugins: false });
  });
  it("Zusammenfassung", () => {
    const d = defaultDecisions(p);
    expect(summarize(p, d)).toEqual({ adopt: 2, overwrite: 0, skip: 5 });
    expect(summarize(p, { ...d, global: true, projects: { ...d.projects, alt: "einstellungen-ueberschreiben" } })).toEqual({ adopt: 3, overwrite: 1, skip: 3 });
  });
});

describe("Warnungen", () => {
  const server = [
    "Plugins fehlen auf diesem Server: scm-x. Die Projekte werden übernommen, laufen aber erst, wenn die Plugins geladen sind.",
    "Hier ist kein auth-Plugin aktiv: Die Benutzer der Datei werden nicht übernommen.",
    "Benutzer von auth-local kommen ohne Passwort an: Ein Admin muss es zurücksetzen (Entscheidung 0023).",
    "Doppelte Ticket-Annahme: Laufen Quelle und Ziel gleichzeitig mit demselben Ticketsystem, nehmen beide dieselben Tickets an. Quelle danach stoppen oder dort die Ticket-Annahme abschalten (QUINE_INTAKE_POLL_MS=0).",
    "Sonstiges",
  ];
  it("Einstufung, Reihenfolge, Titel und Symbol", () => {
    const w = classifyWarnings(server);
    expect(w.map((x) => x.kind)).toEqual(["intake", "auth-local", "plugins", "no-auth", "other"]);
    expect(w[0]?.title).toBe("Doppelte Ticket-Annahme");
    expect(w[0]?.text).toContain("Quelle danach stoppen oder dort die Ticket-Annahme abschalten (QUINE_INTAKE_POLL_MS=0)");
    expect(w.every((x) => x.symbol !== "" && x.title !== "")).toBe(true);
  });
  it("Text bleibt unverändert; leere Liste", () => {
    expect(classifyWarnings(["Sonstiges"])[0]?.text).toBe("Sonstiges");
    expect(classifyWarnings([])).toEqual([]);
  });
});

describe("Fehlercodes und Größen", () => {
  it("Codes aus Status und Servercode", () => {
    expect(exportErrorCode(400, "validation_failed")).toBe("nothing_selected");
    expect(exportErrorCode(413, "export_too_large")).toBe("export_too_large");
    expect(exportErrorCode(422, "secret_in_export")).toBe("secret_in_export");
    expect(exportErrorCode(409, "export_running")).toBe("export_running");
    expect(exportErrorCode(0, "unreachable")).toBe("unreachable");
    expect(exportErrorCode(500, "boom")).toBe("failed");
  });
  it("Meldungen deutsch, Unbekanntes wird allgemein, Secret nur als Name", () => {
    expect(exportErrorMessage("nothing_selected")).toContain("Nichts ausgewählt");
    expect(exportErrorMessage("<script>")).toBe(exportErrorMessage("failed"));
    expect(exportErrorMessage(null)).toBe(exportErrorMessage("failed"));
    expect(exportErrorMessage("secret_in_export", "QUINE_UI_TOKEN")).toContain("Betroffen: QUINE_UI_TOKEN.");
    expect(exportErrorMessage("secret_in_export", "<b>x</b>")).not.toContain("Betroffen");
    expect(exportErrorMessage("export_running", "QUINE_UI_TOKEN")).not.toContain("QUINE_UI_TOKEN");
  });
  it("Meldungen beim Hochladen", () => {
    expect(transferErrorMessage(404, "import_expired", undefined)).toContain("erneut hochladen");
    expect(transferErrorMessage(409, "import_running", "x")).toContain("läuft schon");
    expect(transferErrorMessage(413, undefined, undefined)).toContain("ohne Lauf-Ereignisse");
    expect(transferErrorMessage(422, "invalid_format", "Keine Quine-Exportdatei")).toBe("Keine Quine-Exportdatei");
    expect(transferErrorMessage(500, undefined, undefined)).toContain("500");
  });
  it("Größen", () => {
    expect(formatBytes(10)).toBe("10 B");
    expect(formatBytes(2048)).toMatch(/^2 KB$/);
    expect(formatBytes(MAX_UPLOAD_BYTES)).toMatch(/^200 MB$/);
    expect(formatBytes(-1)).toBe("?");
  });
});
