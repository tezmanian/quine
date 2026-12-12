import type { I18nCtx } from "@/i18n/ctx";
import { tOr, type TFunction } from "@/i18n/translate";
import type {
  ExportRequest,
  ImportDecisions,
  ImportPreview,
  ImportReport,
  PreviewPlugin,
  PreviewProject,
  PreviewSkill,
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

/** Feste Codes der Weiterleitung nach einem fehlgeschlagenen Export (`?exportError=`); nie Werte, nie freier Text. Text: `transfer.exportError.<code>`. */
const EXPORT_ERROR_CODES = ["nothing_selected", "invalid_form", "export_too_large", "export_running", "secret_in_export", "unreachable", "forbidden", "unauthenticated", "failed"] as const;

export const isExportErrorCode = (code: string): boolean => (EXPORT_ERROR_CODES as readonly string[]).includes(code);

/** Meldung zu einem Code; Unbekanntes wird zur allgemeinen Meldung. `secret` ist der vom Server genannte Name (nie ein Wert). */
export function exportErrorMessage(t: TFunction, code: string | null | undefined, secret?: string | null): string {
  const known = code !== null && code !== undefined && isExportErrorCode(code) ? code : "failed";
  const base = t(`transfer.exportError.${known}`);
  if (known === "secret_in_export" && secret !== null && secret !== undefined && /^[\w.:@/ ,-]{1,200}$/.test(secret)) return `${base} ${t("transfer.exportError.affected", { secret })}`;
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

export function formatBytes(bytes: number, format: Pick<I18nCtx["format"], "number">): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${format.number(value, 1)} ${units[i]}`;
}

export const tooLargeMessage = ({ t, format }: I18nCtx, bytes: number): string =>
  t("transfer.error.fileTooLarge", { size: formatBytes(bytes, format), max: formatBytes(MAX_UPLOAD_BYTES, format) });

// ---------------------------------------------------------------------------
// Import: Entscheidungen
// ---------------------------------------------------------------------------

export type UserChoice = "anlegen" | "rolle" | "ueberspringen";

export interface DecisionState {
  projects: Record<string, ProjectDecision>;
  global: boolean;
  plugins: boolean;
  users: Record<string, UserChoice>;
  /** Skill-Name → übernehmen (Standard: nein; nie still übernehmen) */
  skills?: Record<string, boolean>;
}

/** Symbol und Text zum Zustand eines Eintrags der Importvorschau. */
const STATE_SYMBOL: Record<TransferState, string> = { new: "＋", existing: "＝", conflict: "⚠" };
export const stateLabel = (state: TransferState, t: TFunction): { symbol: string; text: string } => ({ symbol: STATE_SYMBOL[state], text: t(`transfer.state.${state}`) });

export const projectChoiceLabel = (choice: ProjectDecision, t: TFunction): string => t(`transfer.projectChoice.${choice}`);
export const userChoiceLabel = (choice: UserChoice, t: TFunction): string => t(`transfer.userChoice.${choice}`);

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
/** Nur neue und abweichende Skills lassen sich übernehmen; gleiche werden übersprungen, ungültige abgelehnt. */
export const skillAdoptable = (skill: Pick<PreviewSkill, "status">): boolean => skill.status === "new" || skill.status === "differs";

export function defaultDecisions(preview: Pick<ImportPreview, "projects" | "users"> & { skills?: PreviewSkill[] }): DecisionState {
  const authActive = preview.users?.authActive === true;
  return {
    projects: Object.fromEntries(preview.projects.map((p): [string, ProjectDecision] => [p.id, p.state === "new" ? "uebernehmen" : "ueberspringen"])),
    global: false,
    plugins: false,
    users: Object.fromEntries((preview.users?.items ?? []).map((u): [string, UserChoice] => [u.id, authActive && u.state === "new" ? "anlegen" : "ueberspringen"])),
    ...(preview.skills === undefined ? {} : { skills: Object.fromEntries(preview.skills.map((k): [string, boolean] => [k.name, false])) }),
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
  const skills: Record<string, boolean> = {};
  for (const k of preview.skills ?? []) skills[k.name] = skillAdoptable(k) && state.skills?.[k.name] === true;
  return { projects, global: preview.global !== undefined && state.global, plugins: preview.plugins !== undefined && state.plugins, users, ...(preview.skills === undefined ? {} : { skills }) };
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
  for (const v of Object.values(d.skills ?? {})) (v ? sum.adopt++ : sum.skip++);
  return sum;
}

export const summaryText = (s: DecisionSummary, t: TFunction): string => t("transfer.summary", { adopt: s.adopt, overwrite: s.overwrite, skip: s.skip });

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

const WARNING_META: Record<WarningKind, { rank: number; symbol: string }> = {
  intake: { rank: 0, symbol: "⚠" },
  "auth-local": { rank: 1, symbol: "⚠" },
  plugins: { rank: 2, symbol: "⚠" },
  conflict: { rank: 3, symbol: "⚠" },
  "no-auth": { rank: 4, symbol: "ℹ" },
  other: { rank: 5, symbol: "ℹ" },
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
export function classifyWarnings(warnings: readonly string[], t: TFunction): ClassifiedWarning[] {
  return warnings
    .map((text, i) => ({ text, i, kind: warningKind(text) }))
    .sort((a, b) => WARNING_META[a.kind].rank - WARNING_META[b.kind].rank || a.i - b.i)
    .map(({ text, kind }) => ({ kind, symbol: WARNING_META[kind].symbol, title: t(`transfer.warning.${kind}`), text }));
}

// ---------------------------------------------------------------------------
// Fehler beim Hochladen und Importieren
// ---------------------------------------------------------------------------

/** Meldung zu einer Fehlerantwort der Route Handler (`{ error: { code, message } }`; die Meldung ist dort schon in der Sprache der Anfrage). */
export function transferErrorMessage(t: TFunction, status: number, code: string | undefined, message: string | undefined): string {
  if (code === "import_expired" || status === 404) return t("transfer.error.expired");
  if (status === 409) return t("transfer.error.busy");
  if (status === 413) return t("transfer.error.tooLarge");
  if (status === 401) return t("transfer.error.unauthenticated");
  if (status === 403) return t("transfer.error.forbidden");
  return message !== undefined && message !== "" ? message : t("transfer.error.http", { status });
}

export interface ReportLine {
  label: string;
  value: number;
}

/** Zeilen des Berichts (nur Zahlen ungleich 0, außer Projekte). */
export function reportLines(report: ImportReport, t: TFunction): ReportLine[] {
  const c = report.imported;
  const lines: ReportLine[] = [
    { label: t("transfer.report.projects"), value: c.projects },
    { label: t("transfer.report.projectSettings"), value: c.projectSettings },
    { label: t("transfer.report.tasks"), value: c.tasks },
    { label: t("transfer.report.plans"), value: c.plans },
    { label: t("transfer.report.runs"), value: c.runs },
    { label: t("transfer.report.patches"), value: c.patches },
    { label: t("transfer.report.eventLines"), value: c.eventLines },
    { label: t("transfer.report.users"), value: c.users },
    { label: t("transfer.report.usersRoleChanged"), value: c.usersRoleChanged },
    { label: t("transfer.report.plugins"), value: c.plugins },
    { label: t("transfer.report.skills"), value: c.skills ?? 0 },
    { label: t("transfer.report.interruptedTasks"), value: c.interruptedTasks },
    { label: t("transfer.report.interruptedRuns"), value: c.interruptedRuns },
  ];
  return lines.filter((l, i) => i === 0 || l.value > 0);
}

/** Art eines übersprungenen Eintrags; Unbekanntes bleibt, wie es der Server nennt. */
export const skippedKindLabel = (kind: string, t: TFunction): string => tOr(t, `transfer.skippedKind.${kind}`, kind);

export type { PreviewPlugin, PreviewProject, PreviewUser };
