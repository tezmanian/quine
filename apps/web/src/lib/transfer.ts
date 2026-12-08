import type {
  ExportRequest,
  ImportDecisions,
  ImportPreview,
  ImportReport,
  PreviewPlugin,
  PreviewProject,
  PreviewUser,
  ProjectDecision,
  TransferState,
} from "./types";

/**
 * Reine Funktionen für die Seite Import/Export (Entscheidung 0024): Auswahl des Exports, Entscheidungen des Imports,
 * Warnungen und Meldungen. Keine Abhängigkeit von Next.js, damit alles ohne Browser testbar ist.
 */

// ---------------------------------------------------------------------------
// Export: Auswahl
// ---------------------------------------------------------------------------

export interface ProjectPick {
  selected: boolean;
  tasks: boolean;
  events: boolean;
}

export interface ExportSelection {
  projects: Record<string, ProjectPick>;
  global: boolean;
  plugins: boolean;
  users: boolean;
}

export const emptySelection = (projectIds: readonly string[] = []): ExportSelection => ({
  projects: Object.fromEntries(projectIds.map((id) => [id, { selected: false, tasks: false, events: false }])),
  global: false,
  plugins: false,
  users: false,
});

const pickOf = (sel: ExportSelection, id: string): ProjectPick => sel.projects[id] ?? { selected: false, tasks: false, events: false };

/** Projekt an/aus: Abwählen setzt „mit Aufgaben“ und „mit Lauf-Ereignissen“ zurück. */
export function setProject(sel: ExportSelection, id: string, on: boolean): ExportSelection {
  return { ...sel, projects: { ...sel.projects, [id]: on ? { ...pickOf(sel, id), selected: true } : { selected: false, tasks: false, events: false } } };
}

/** „mit Aufgaben“ wählt das Projekt mit; Abwählen nimmt die Lauf-Ereignisse mit. */
export function setTasks(sel: ExportSelection, id: string, on: boolean): ExportSelection {
  const p = pickOf(sel, id);
  return { ...sel, projects: { ...sel.projects, [id]: on ? { selected: true, tasks: true, events: p.events } : { ...p, tasks: false, events: false } } };
}

/** Lauf-Ereignisse gibt es nur mit Aufgaben; Anwählen wählt beides mit. */
export function setEvents(sel: ExportSelection, id: string, on: boolean): ExportSelection {
  const p = pickOf(sel, id);
  return { ...sel, projects: { ...sel.projects, [id]: on ? { selected: true, tasks: true, events: true } : { ...p, events: false } } };
}

export function selectAll(sel: ExportSelection): ExportSelection {
  return { projects: Object.fromEntries(Object.keys(sel.projects).map((id) => [id, { selected: true, tasks: true, events: true }])), global: true, plugins: true, users: true };
}

export const selectNone = (sel: ExportSelection): ExportSelection => emptySelection(Object.keys(sel.projects));

export const isEmptySelection = (sel: ExportSelection): boolean =>
  !sel.global && !sel.plugins && !sel.users && !Object.values(sel.projects).some((p) => p.selected);

/** Anfrage an den Server; Unterhaken zählen nur bei gewähltem Projekt (und Ereignisse nur mit Aufgaben). */
export function toExportRequest(sel: ExportSelection): ExportRequest {
  const projects = Object.entries(sel.projects)
    .filter(([, p]) => p.selected)
    .map(([id, p]) => ({ id, tasks: p.tasks, events: p.tasks && p.events }));
  return { projects, global: sel.global, plugins: sel.plugins, users: sel.users };
}

/** Feldnamen des Formulars (`application/x-www-form-urlencoded`); je Projekt ein Wert gleicher Feldnamen. */
export const EXPORT_FIELDS = { project: "project", tasks: "tasks", events: "events", global: "global", plugins: "plugins", users: "users" } as const;

export function toFormFields(sel: ExportSelection): [string, string][] {
  const out: [string, string][] = [];
  for (const [id, p] of Object.entries(sel.projects)) {
    if (!p.selected) continue;
    out.push([EXPORT_FIELDS.project, id]);
    if (p.tasks) out.push([EXPORT_FIELDS.tasks, id]);
    if (p.tasks && p.events) out.push([EXPORT_FIELDS.events, id]);
  }
  if (sel.global) out.push([EXPORT_FIELDS.global, "on"]);
  if (sel.plugins) out.push([EXPORT_FIELDS.plugins, "on"]);
  if (sel.users) out.push([EXPORT_FIELDS.users, "on"]);
  return out;
}

export type ParsedExport = { ok: true; request: ExportRequest } | { ok: false; code: string };

const MAX_ID = 200;
const MAX_PROJECTS = 1000;

/**
 * Formularfelder → Anfrage, streng: unbekannte Felder, doppelte Werte und unbekannte Schalterwerte werden abgelehnt
 * (`invalid_form`), ebenso „nichts ausgewählt“ (`nothing_selected`).
 */
export function fromFormFields(entries: Iterable<[string, unknown]>): ParsedExport {
  const lists: Record<"project" | "tasks" | "events", string[]> = { project: [], tasks: [], events: [] };
  const flags = { global: false, plugins: false, users: false };
  const seenFlags = new Set<string>();
  let count = 0;
  for (const [name, value] of entries) {
    if (++count > 3 * MAX_PROJECTS + 3) return { ok: false, code: "invalid_form" };
    if (typeof value !== "string") return { ok: false, code: "invalid_form" };
    if (name === "project" || name === "tasks" || name === "events") {
      if (value === "" || value.length > MAX_ID || lists[name].includes(value)) return { ok: false, code: "invalid_form" };
      lists[name].push(value);
    } else if (name === "global" || name === "plugins" || name === "users") {
      if (value !== "on" || seenFlags.has(name)) return { ok: false, code: "invalid_form" };
      seenFlags.add(name);
      flags[name] = true;
    } else {
      return { ok: false, code: "invalid_form" };
    }
  }
  // Unterhaken ohne Oberhaken zählen nicht (Abwählen setzt sie zurück); „Ereignisse“ gibt es nur mit „Aufgaben“.
  const projects = lists.project.map((id) => {
    const tasks = lists.tasks.includes(id);
    return { id, tasks, events: tasks && lists.events.includes(id) };
  });
  const request: ExportRequest = { projects, ...flags };
  if (projects.length === 0 && !flags.global && !flags.plugins && !flags.users) return { ok: false, code: "nothing_selected" };
  return { ok: true, request };
}

/** Feste Codes der Weiterleitung nach einem fehlgeschlagenen Export (`?exportError=`); nie Werte, nie freier Text. */
const EXPORT_ERRORS: Record<string, string> = {
  nothing_selected: "Nichts ausgewählt: Bitte mindestens ein Projekt, die globalen Einstellungen, die Plugin-Konfiguration oder Benutzer und Rollen wählen.",
  invalid_form: "Die Auswahl ist ungültig. Bitte die Seite neu laden und noch einmal wählen.",
  export_too_large: "Der Export ist zu groß. Bitte ohne Lauf-Ereignisse erneut exportieren.",
  export_running: "Es läuft schon ein Export. Bitte warten, bis er fertig ist.",
  secret_in_export: "Der Export wurde abgebrochen, weil die Datei ein Secret enthalten würde. Es wird nie ein Export mit Secrets ausgeliefert.",
  unreachable: "Der Server ist nicht erreichbar.",
  forbidden: "Keine Berechtigung für Import und Export.",
  unauthenticated: "Nicht angemeldet.",
  failed: "Der Export ist fehlgeschlagen.",
};

export const isExportErrorCode = (code: string): boolean => Object.hasOwn(EXPORT_ERRORS, code);

/** Meldung zu einem Code; Unbekanntes wird zur allgemeinen Meldung. `secret` ist der vom Server genannte Name (nie ein Wert). */
export function exportErrorMessage(code: string | null | undefined, secret?: string | null): string {
  const known = code !== null && code !== undefined && isExportErrorCode(code) ? code : "failed";
  const base = EXPORT_ERRORS[known] as string;
  if (known === "secret_in_export" && secret !== null && secret !== undefined && /^[\w.:@/ ,-]{1,200}$/.test(secret)) return `${base} Betroffen: ${secret}.`;
  return base;
}

/** Code aus einem Fehler des Servers (Status und Code des Servers). */
export function exportErrorCode(status: number, serverCode: string): string {
  if (isExportErrorCode(serverCode) && serverCode !== "failed") return serverCode;
  if (status === 413) return "export_too_large";
  if (status === 409) return "export_running";
  if (status === 0) return "unreachable";
  if (status === 403) return "forbidden";
  if (status === 401) return "unauthenticated";
  if (status === 400) return "nothing_selected";
  return "failed";
}

// ---------------------------------------------------------------------------
// Größen
// ---------------------------------------------------------------------------

export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toLocaleString("de-DE", { maximumFractionDigits: 1 })} ${units[i]}`;
}

export const tooLargeMessage = (bytes: number): string =>
  `Die Datei ist ${formatBytes(bytes)} groß; erlaubt sind ${formatBytes(MAX_UPLOAD_BYTES)} (gepackt). Bitte ohne Lauf-Ereignisse erneut exportieren.`;

// ---------------------------------------------------------------------------
// Import: Entscheidungen
// ---------------------------------------------------------------------------

export type UserChoice = "anlegen" | "rolle" | "ueberspringen";

export interface DecisionState {
  projects: Record<string, ProjectDecision>;
  global: boolean;
  plugins: boolean;
  users: Record<string, UserChoice>;
}

export const STATE_LABEL: Record<TransferState, { symbol: string; text: string }> = {
  new: { symbol: "＋", text: "Neu" },
  existing: { symbol: "＝", text: "Existiert schon" },
  conflict: { symbol: "⚠", text: "Konflikt" },
};

export const PROJECT_CHOICE_LABEL: Record<ProjectDecision, string> = {
  uebernehmen: "Übernehmen",
  ueberspringen: "Überspringen",
  "einstellungen-ueberschreiben": "Einstellungen überschreiben",
};
export const USER_CHOICE_LABEL: Record<UserChoice, string> = { anlegen: "Anlegen", rolle: "Rolle übernehmen", ueberspringen: "Überspringen" };

/** Zulässige Optionen je Zustand (der Server lehnt anderes mit 422 ab). Konflikt: nur überspringen. */
export function projectOptions(state: TransferState): ProjectDecision[] {
  if (state === "new") return ["uebernehmen", "ueberspringen"];
  if (state === "existing") return ["ueberspringen", "einstellungen-ueberschreiben"];
  return ["ueberspringen"];
}

export function userOptions(state: TransferState): UserChoice[] {
  if (state === "new") return ["anlegen", "ueberspringen"];
  if (state === "existing") return ["ueberspringen", "rolle"];
  return ["ueberspringen"];
}

/** Neu → übernehmen; existiert/Konflikt → überspringen; globale Einstellungen und Plugins → nein; neue Benutzer → anlegen. */
export function defaultDecisions(preview: Pick<ImportPreview, "projects" | "users">): DecisionState {
  const authActive = preview.users?.authActive === true;
  return {
    projects: Object.fromEntries(preview.projects.map((p): [string, ProjectDecision] => [p.id, p.state === "new" ? "uebernehmen" : "ueberspringen"])),
    global: false,
    plugins: false,
    users: Object.fromEntries((preview.users?.items ?? []).map((u): [string, UserChoice] => [u.id, authActive && u.state === "new" ? "anlegen" : "ueberspringen"])),
  };
}

/** Eine Auswahl setzen; Unzulässiges bleibt unverändert (die Oberfläche nimmt nie still etwas anderes). */
export function setProjectChoice(state: DecisionState, preview: Pick<ImportPreview, "projects">, id: string, choice: ProjectDecision): DecisionState {
  const p = preview.projects.find((x) => x.id === id);
  if (!p || !projectOptions(p.state).includes(choice)) return state;
  return { ...state, projects: { ...state.projects, [id]: choice } };
}

export function setUserChoice(state: DecisionState, preview: Pick<ImportPreview, "users">, id: string, choice: UserChoice): DecisionState {
  const u = preview.users?.items.find((x) => x.id === id);
  if (!u || preview.users?.authActive !== true || !userOptions(u.state).includes(choice)) return state;
  return { ...state, users: { ...state.users, [id]: choice } };
}

/** Entscheidungen des Servers; nur zulässige Werte, fehlende Einträge gelten dort als „überspringen“. */
export function toImportDecisions(preview: ImportPreview, state: DecisionState): ImportDecisions {
  const projects: ImportDecisions["projects"] = {};
  for (const p of preview.projects) {
    const choice = state.projects[p.id] ?? "ueberspringen";
    projects[p.id] = projectOptions(p.state).includes(choice) ? choice : "ueberspringen";
  }
  const users: ImportDecisions["users"] = {};
  if (preview.users?.authActive === true) {
    for (const u of preview.users.items) {
      const choice = state.users[u.id] ?? "ueberspringen";
      users[u.id] = userOptions(u.state).includes(choice) ? { create: choice === "anlegen", role: choice === "rolle" } : { create: false, role: false };
    }
  }
  return { projects, global: preview.global !== undefined && state.global, plugins: preview.plugins !== undefined && state.plugins, users };
}

export interface DecisionSummary {
  adopt: number;
  skip: number;
  overwrite: number;
}

/** Wie viele Einträge übernommen, überschrieben (Einstellungen) und übersprungen werden. */
export function summarize(preview: ImportPreview, state: DecisionState): DecisionSummary {
  const d = toImportDecisions(preview, state);
  const sum: DecisionSummary = { adopt: 0, skip: 0, overwrite: 0 };
  for (const v of Object.values(d.projects)) {
    if (v === "uebernehmen") sum.adopt++;
    else if (v === "einstellungen-ueberschreiben") sum.overwrite++;
    else sum.skip++;
  }
  for (const u of Object.values(d.users)) (u.create || u.role ? sum.adopt++ : sum.skip++);
  if (preview.global) (d.global ? sum.adopt++ : sum.skip++);
  if (preview.plugins) (d.plugins ? sum.adopt++ : sum.skip++);
  return sum;
}

export const summaryText = (s: DecisionSummary): string =>
  `${s.adopt} übernehmen, ${s.overwrite} Einstellungen überschreiben, ${s.skip} überspringen`;

// ---------------------------------------------------------------------------
// Warnungen
// ---------------------------------------------------------------------------

export type WarningKind = "intake" | "plugins" | "auth-local" | "no-auth" | "conflict" | "other";

export interface ClassifiedWarning {
  kind: WarningKind;
  symbol: string;
  title: string;
  text: string;
}

const WARNING_META: Record<WarningKind, { rank: number; symbol: string; title: string }> = {
  intake: { rank: 0, symbol: "⚠", title: "Doppelte Ticket-Annahme" },
  "auth-local": { rank: 1, symbol: "⚠", title: "Benutzer ohne Passwort" },
  plugins: { rank: 2, symbol: "⚠", title: "Fehlende Plugins" },
  conflict: { rank: 3, symbol: "⚠", title: "Konflikt" },
  "no-auth": { rank: 4, symbol: "ℹ", title: "Kein auth-Plugin" },
  other: { rank: 5, symbol: "ℹ", title: "Hinweis" },
};

export function warningKind(text: string): WarningKind {
  if (/Ticket-Annahme|Ticketsystem/.test(text)) return "intake";
  if (/auth-local/.test(text)) return "auth-local";
  if (/Plugins fehlen/.test(text)) return "plugins";
  if (/kein auth-Plugin/i.test(text)) return "no-auth";
  if (/andere[mn] Repo/.test(text)) return "conflict";
  return "other";
}

/** Warnungen des Servers mit Titel und Symbol, wichtigste zuerst (doppelte Ticket-Annahme vor dem Rest). */
export function classifyWarnings(warnings: readonly string[]): ClassifiedWarning[] {
  return warnings
    .map((text, i) => ({ text, i, kind: warningKind(text) }))
    .sort((a, b) => WARNING_META[a.kind].rank - WARNING_META[b.kind].rank || a.i - b.i)
    .map(({ text, kind }) => ({ kind, symbol: WARNING_META[kind].symbol, title: WARNING_META[kind].title, text }));
}

// ---------------------------------------------------------------------------
// Fehler beim Hochladen und Importieren
// ---------------------------------------------------------------------------

/** Meldung zu einer Fehlerantwort der Route Handler (`{ error: { code, message } }`). */
export function transferErrorMessage(status: number, code: string | undefined, message: string | undefined): string {
  if (code === "import_expired" || status === 404) return "Die Importdatei ist abgelaufen oder unbekannt (sie wird 30 Minuten gehalten). Bitte die Datei erneut hochladen.";
  if (status === 409) return "Es läuft schon ein Upload oder Import. Bitte warten, bis er fertig ist, und es dann noch einmal versuchen.";
  if (status === 413) return "Die Datei ist zu groß (erlaubt sind 200 MB gepackt). Bitte ohne Lauf-Ereignisse erneut exportieren.";
  if (status === 401) return "Nicht angemeldet. Bitte die Seite neu laden und anmelden.";
  if (status === 403) return "Keine Berechtigung für Import und Export.";
  return message !== undefined && message !== "" ? message : `Fehler (HTTP ${status}).`;
}

export interface ReportLine {
  label: string;
  value: number;
}

/** Zeilen des Berichts (nur Zahlen ungleich 0, außer Projekte). */
export function reportLines(report: ImportReport): ReportLine[] {
  const c = report.imported;
  const lines: ReportLine[] = [
    { label: "Projekte", value: c.projects },
    { label: "Einstellungen von Projekten", value: c.projectSettings },
    { label: "Aufgaben", value: c.tasks },
    { label: "Pläne", value: c.plans },
    { label: "Läufe", value: c.runs },
    { label: "Patches", value: c.patches },
    { label: "Ereigniszeilen", value: c.eventLines },
    { label: "Benutzer", value: c.users },
    { label: "Rollen geändert", value: c.usersRoleChanged },
    { label: "Plugin-Konfigurationen", value: c.plugins },
    { label: "Als unterbrochen übernommene Aufgaben", value: c.interruptedTasks },
    { label: "Als unterbrochen übernommene Läufe", value: c.interruptedRuns },
  ];
  return lines.filter((l, i) => i === 0 || l.value > 0);
}

export const SKIPPED_KIND_LABEL: Record<string, string> = { project: "Projekt", task: "Aufgabe", plan: "Plan", run: "Lauf", user: "Benutzer", plugin: "Plugin" };

export type { PreviewPlugin, PreviewProject, PreviewUser };
