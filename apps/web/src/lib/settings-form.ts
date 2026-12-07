import type { GlobalSettingKey, SettingSource, SettingsView, WorkerSettingsReport } from "./types";

/**
 * Einstellungen der Web-UI (Entscheidung 0019, Baustein B): Aufbau der Seite, Umrechnung der Eingaben und Anzeige der Quelle.
 * Alles rein, damit es ohne Browser testbar ist. Weitere Abschnitte (Sandbox-Grenzen, Abfrage-Intervalle, Anmeldung und Benutzer
 * aus Entscheidung 0017) kommen als weitere Einträge in `SECTIONS` dazu.
 */

export type Unit = "count" | "minutes" | "seconds";

export interface SettingField {
  key: GlobalSettingKey;
  label: string;
  unit: Unit;
  /** kleinster erlaubter Wert in der Einheit der Eingabe */
  min: number;
  max?: number;
  description: string;
  /** Wert 0 bedeutet „aus“ */
  zeroMeansOff?: boolean;
  /** Der Wert wird gespeichert, wirkt aber noch nicht (Hinweis an der Eingabe) */
  notYetEffective?: string;
  /** Gibt es den Wert auch je Projekt? */
  perProject?: boolean;
}

export interface SettingsSection {
  id: string;
  title: string;
  description: string;
  fields: SettingField[];
}

export const SECTIONS: SettingsSection[] = [
  {
    id: "worker",
    title: "Worker und Agent",
    description: "Gilt für alle Worker; Änderungen wirken ohne Neustart (der Worker fragt mindestens jede Minute und vor jedem Abholen eines Jobs).",
    fields: [
      {
        key: "worker.concurrency",
        label: "Gleichzeitige Jobs je Worker",
        unit: "count",
        min: 1,
        max: 8,
        description: "Gilt sofort für neue Jobs. Laufende Jobs werden nie abgebrochen, auch wenn der Wert sinkt.",
      },
      {
        key: "agent.timeoutMs",
        label: "Zeitlimit eines Agent-Laufs",
        unit: "minutes",
        min: 1,
        description: "Zählt ab dem Start des Agents und gilt ab dem nächsten Lauf. Danach bricht der Worker den Lauf ab und meldet ihn als gescheitert.",
      },
    ],
  },
  {
    id: "snapshot",
    title: "Sicherung",
    description: "Zwischenstände laufender Aufgaben sichern, damit nach einem Abbruch nichts verloren geht.",
    fields: [
      {
        key: "snapshot.intervalMs",
        label: "Abstand der Zwischensicherung",
        unit: "seconds",
        min: 0,
        zeroMeansOff: true,
        perProject: true,
        description: "Der Worker sichert den Stand eines laufenden Builds alle so viele Sekunden, aber nur bei Änderungen, auf dem Branch quine-wip/<Aufgabe>; der nächste Lauf der Aufgabe macht damit weiter. 0 schaltet die Sicherung aus. Je Projekt lässt sich ein eigener Wert setzen; Änderungen wirken ohne Neustart.",
      },
    ],
  },
];

export const UNIT_LABELS: Record<Unit, string> = { count: "", minutes: "Minuten", seconds: "Sekunden" };
const UNIT_FACTOR: Record<Unit, number> = { count: 1, minutes: 60_000, seconds: 1000 };

export const SOURCE_LABELS: Record<SettingSource, string> = {
  env: "Umgebung des Workers",
  file: "worker-plugins.json",
  default: "Standard",
};

export const fieldOf = (key: string): SettingField | undefined => SECTIONS.flatMap((s) => s.fields).find((f) => f.key === key);

/** Wert des Servers (ms bzw. Anzahl) in die Einheit der Eingabe, ohne unnötige Nachkommastellen. */
export function toDisplay(field: Pick<SettingField, "unit">, value: number): string {
  const n = value / UNIT_FACTOR[field.unit];
  return String(Math.round(n * 100) / 100).replace(".", ",");
}

/** Wert mit Einheit für Texte: „120 Minuten“, „3“, „aus“. */
export function formatValue(field: SettingField, value: number): string {
  if (field.zeroMeansOff && value === 0) return "aus";
  const unit = UNIT_LABELS[field.unit];
  return unit === "" ? toDisplay(field, value) : `${toDisplay(field, value)} ${unit}`;
}

export type Parsed = { ok: true; value: number | null } | { ok: false; error: string };

/**
 * Eingabe → Wert für den Server. Leer = nicht in der UI setzen (`null`, der Wert fällt auf Umgebung/Datei bzw. Standard zurück).
 * Dezimalkomma und -punkt sind erlaubt, bei Minuten und Sekunden auch Bruchteile.
 */
export function parseInput(field: SettingField, raw: string): Parsed {
  const text = raw.trim().replace(",", ".");
  if (text === "") return { ok: true, value: null };
  if (!/^\d+(\.\d+)?$/.test(text)) return { ok: false, error: `${field.label}: Bitte eine Zahl eingeben.` };
  const n = Number(text);
  if (field.unit === "count" && !Number.isInteger(n)) return { ok: false, error: `${field.label}: Bitte eine ganze Zahl eingeben.` };
  if (n < field.min) return { ok: false, error: `${field.label}: mindestens ${field.min}${field.unit === "count" ? "" : ` ${UNIT_LABELS[field.unit]}`}.` };
  if (field.max !== undefined && n > field.max) return { ok: false, error: `${field.label}: höchstens ${field.max}.` };
  return { ok: true, value: Math.round(n * UNIT_FACTOR[field.unit]) };
}

export const projectFieldName = (projectId: string, key: string): string => `project:${projectId}:${key}`;

export interface PatchResult {
  patch: Record<string, unknown>;
  errors: Record<string, string>;
}

/**
 * Baut den Body für `PATCH /api/settings` aus einem Formular. Berücksichtigt nur Felder, die im Formular vorkommen und der Seite
 * bekannt sind (globale Werte: Feldname = Schlüssel; je Projekt: `project:<id>:<Schlüssel>`).
 */
export function patchFromForm(form: FormData): PatchResult {
  const patch: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const projects: Record<string, Record<string, number | null>> = {};
  for (const [name, raw] of form.entries()) {
    if (typeof raw !== "string") continue;
    const m = /^project:([^:]+):(.+)$/.exec(name);
    const field = fieldOf(m ? (m[2] as string) : name);
    if (!field || (m && !field.perProject)) continue;
    const parsed = parseInput(field, raw);
    if (!parsed.ok) {
      errors[name] = parsed.error;
      continue;
    }
    if (m) (projects[m[1] as string] ??= {})[field.key] = parsed.value;
    else patch[field.key] = parsed.value;
  }
  if (Object.keys(projects).length > 0) patch["projects"] = projects;
  return { patch, errors };
}

/** Body für „Zurücksetzen“ eines Werts (global oder je Projekt); `undefined`, wenn der Schlüssel unbekannt ist. */
export function resetPatch(key: string, projectId?: string): Record<string, unknown> | undefined {
  const field = fieldOf(key);
  if (!field) return undefined;
  if (projectId === undefined || projectId === "") return { [field.key]: null };
  if (!field.perProject) return undefined;
  return { projects: { [projectId]: { [field.key]: null } } };
}

export interface Origin {
  /** „in der UI gesetzt“, „wirksam beim Worker“, „Standard“ oder „kein Worker gemeldet“ */
  kind: "ui" | "worker" | "default" | "no-worker";
  text: string;
}

/**
 * Woher ein Wert kommt: zuerst der UI-Wert; sonst der wirksame Wert, den ein Worker gemeldet hat („wirksam beim Worker:
 * 120 Minuten (Standard)“), sonst „kein Worker gemeldet“. Werte ohne Meldung des Workers (Sicherung) zeigen den Standard.
 */
export function describeOrigin(field: SettingField, view: SettingsView): Origin {
  const entry = view.global[field.key];
  if (entry.ui !== null) return { kind: "ui", text: `in der UI gesetzt: ${formatValue(field, entry.ui)}` };
  const report = latestReport(view.workers);
  const effective = report && (field.key === "worker.concurrency" || field.key === "agent.timeoutMs") ? report.effective[field.key] : undefined;
  if (effective) return { kind: "worker", text: `wirksam beim Worker: ${formatValue(field, effective.value)} (${SOURCE_LABELS[effective.source]})` };
  if (field.key === "snapshot.intervalMs") return { kind: "default", text: `Standard: ${formatValue(field, entry.default)}` };
  return { kind: "no-worker", text: `kein Worker gemeldet (Standard ohne Angabe: ${formatValue(field, entry.default)})` };
}

export const latestReport = (workers: WorkerSettingsReport[]): WorkerSettingsReport | undefined =>
  [...workers].sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))[0];

/**
 * Warnung, wenn das Zeitlimit über der harten Obergrenze des Agent-Plugins liegt: Dann greift die Obergrenze zuerst.
 * `value` ist der Wert, der gelten soll (UI-Wert oder wirksamer Wert des Workers).
 */
export function timeoutWarning(view: SettingsView): string | undefined {
  const field = fieldOf("agent.timeoutMs");
  if (!field) return undefined;
  const report = latestReport(view.workers);
  const max = report?.effective["agent.maxTimeoutMs"];
  const value = view.global["agent.timeoutMs"].ui ?? report?.effective["agent.timeoutMs"].value;
  if (max === undefined || max === null || value === undefined || value <= max) return undefined;
  return `Das Zeitlimit (${formatValue(field, value)}) liegt über der Obergrenze des Agent-Plugins (${formatValue(field, max)}, timeoutMs in worker-plugins.json): Es greift die Obergrenze.`;
}
