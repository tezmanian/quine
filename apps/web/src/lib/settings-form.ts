import type { ProjectSettingEntry, SettingDef, SettingSource, SettingsView, SettingUnit, SettingValue, WorkerSettingsReport } from "./types";

/**
 * Einstellungen der Web-UI (Entscheidung 0019, Baustein B; Register: Entscheidung 0021, Baustein A): Aufbau der Seiten aus dem
 * Register des Servers, Umrechnung der Eingaben und Anzeige der Quelle. Alles rein, damit es ohne Browser testbar ist. Eine neue
 * Einstellung braucht hier keinen Code: Abschnitte, Felder, Einheiten und Grenzen kommen aus `SettingsView.registry`.
 */

export type Unit = SettingUnit;
export type Scope = "global" | "project";

interface FieldBase {
  key: string;
  label: string;
  description: string;
  /** Der Wert wird gespeichert, wirkt aber noch nicht (Hinweis an der Eingabe) */
  notYetEffective?: string;
  /** Gibt es den Wert auch je Projekt? */
  perProject: boolean;
  /** Gibt es den Wert global? */
  global: boolean;
}

/** Zahl mit Einheit und Grenzen */
export interface IntField extends FieldBase {
  type: "int";
  unit: Unit;
  /** kleinster erlaubter Wert in der Einheit der Eingabe */
  min: number;
  max?: number;
  /** Wert 0 bedeutet „aus“ */
  zeroMeansOff?: boolean;
}

/** Schalter: Dreizustands-Schalter „nicht gesetzt (Standard)“, „an“, „aus“; ohne Einheit und Grenzen */
export interface BoolField extends FieldBase {
  type: "bool";
}

/** Text; mit `format: "repo-path"` wie auf dem Server geprüft (`validateRepoPath`) */
export interface StringField extends FieldBase {
  type: "string";
  maxLength: number;
  format?: "repo-path";
}

/** Auswahl aus festen Optionen; die erste Option (Wert `""`) ist „nicht gesetzt (Standard)“ */
export interface ChoiceField extends FieldBase {
  type: "choice";
  options: { value: string; label: string }[];
}

export type SettingField = IntField | BoolField | StringField | ChoiceField;

/**
 * Gespiegelt aus `validateRepoPath` des Servers (maßgeblich): Formularhilfe, damit der Fehler vor dem Speichern erscheint.
 * Liefert den Grund oder `null`.
 */
export function validateRepoPath(value: string): string | null {
  if (value.length === 0) return "Der Pfad darf nicht leer sein";
  if (value.length > 200) return "Der Pfad darf höchstens 200 Zeichen lang sein";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return "Der Pfad darf keine Steuerzeichen enthalten";
  if (value !== value.trim()) return "Der Pfad darf nicht mit Leerzeichen beginnen oder enden";
  if (value.includes("\\")) return "Der Pfad darf nur / als Trenner verwenden (kein \\)";
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return "Der Pfad muss relativ zum Repo sein";
  if (value.endsWith("/")) return "Der Pfad darf nicht mit / enden";
  for (const segment of value.split("/")) {
    if (segment === "") return "Der Pfad darf keine leeren Segmente enthalten";
    if (segment === "." || segment === "..") return "Der Pfad darf kein . oder .. enthalten";
    if (!/^[A-Za-z0-9._-]+$/.test(segment)) return "Der Pfad darf je Segment nur die Zeichen A-Z, a-z, 0-9, . _ - enthalten";
    if (segment === ".git" || segment === ".quine") return `Der Pfad darf kein Segment ${segment} enthalten`;
  }
  return null;
}

/** Zustand eines Schalters im Formular: `""` = nicht gesetzt (Standard), sonst `"true"` / `"false"`; so steht er im versteckten Feld. */
export type BoolState = "" | "true" | "false";

/** Beschriftung je Zustand neben dem Schalter. */
export const BOOL_STATE_LABELS: Record<BoolState, string> = { "": "Standard", true: "an", false: "aus" };

/** Zustand aus dem Wert des Formulars; alles Unbekannte gilt als „nicht gesetzt“. */
export const toBoolState = (value: string): BoolState => (value === "true" || value === "false" ? value : "");

/** Klick auf den Schalter: nicht gesetzt → an → aus → nicht gesetzt. Ein Kontrollkästchen könnte „nicht gesetzt“ nicht darstellen (fehlt im FormData). */
export function nextBoolState(state: BoolState): BoolState {
  return state === "" ? "true" : state === "true" ? "false" : "";
}

/** Wert des versteckten Feldes (`""`, `"true"`, `"false"`) – derselbe Text, den `parseInput` für bool liest. */
export const hiddenBoolValue = (state: BoolState): string => state;

/** Wert für `aria-checked` des Schalters: nicht gesetzt = `mixed`. */
export const ariaCheckedOf = (state: BoolState): "true" | "false" | "mixed" => (state === "" ? "mixed" : state);

/** Einheit zum Anzeigen; Schalter haben keine. */
export const unitOf = (field: SettingField): Unit | undefined => (field.type === "int" ? field.unit : undefined);

export interface SettingsSection {
  id: string;
  title: string;
  description: string;
  fields: SettingField[];
}

export const UNIT_LABELS: Record<Unit, string> = { count: "", minutes: "Minuten", seconds: "Sekunden" };
const UNIT_FACTOR: Record<Unit, number> = { count: 1, minutes: 60_000, seconds: 1000 };

export const SOURCE_LABELS: Record<SettingSource, string> = {
  env: "Umgebung des Workers",
  file: "worker-plugins.json",
  default: "Standard",
};

/** Eintrag des Registers → Feld; Grenzen von der Basiseinheit in die Einheit der Eingabe umgerechnet. */
export function fieldFromDef(def: SettingDef): SettingField {
  const common = {
    key: def.key,
    label: def.label,
    description: def.description,
    ...(def.notYetEffective ? { notYetEffective: def.notYetEffective } : {}),
    perProject: def.scope !== "global",
    global: def.scope !== "project",
  };
  if (def.type === "bool") return { type: "bool", ...common };
  if (def.type === "string") return { type: "string", maxLength: def.maxLength, ...(def.format ? { format: def.format } : {}), ...common };
  if (def.type === "choice") {
    return {
      type: "choice",
      options: [{ value: "", label: "nicht gesetzt (Standard)" }, ...def.options.map((value) => ({ value, label: def.optionLabels?.[value] ?? value }))],
      ...common,
    };
  }
  const factor = UNIT_FACTOR[def.unit];
  return {
    type: "int",
    unit: def.unit,
    min: def.min / factor,
    ...(def.max === undefined ? {} : { max: def.max / factor }),
    ...(def.zeroMeansOff ? { zeroMeansOff: true } : {}),
    ...common,
  };
}

const inScope = (def: Pick<SettingDef, "scope">, scope: Scope): boolean => def.scope === "both" || def.scope === scope;

/** Abschnitte der Seite für einen Bereich: nur Abschnitte mit mindestens einem Feld, in der Reihenfolge des Servers. */
export function sectionsFor(view: Pick<SettingsView, "registry" | "sections">, scope: Scope): SettingsSection[] {
  const known = new Set(view.sections.map((s) => s.id));
  const all = [...view.sections, ...unknownSections(view.registry, known)];
  return all
    .map((section) => ({ ...section, fields: view.registry.filter((d) => d.section === section.id && inScope(d, scope)).map(fieldFromDef) }))
    .filter((section) => section.fields.length > 0);
}

/** Ein Eintrag mit einem Abschnitt, den der Server nicht beschreibt, bleibt sichtbar (Abschnitt mit seiner ID als Titel). */
function unknownSections(registry: SettingDef[], known: Set<string>): { id: string; title: string; description: string }[] {
  const ids = [...new Set(registry.map((d) => d.section))].filter((id) => !known.has(id));
  return ids.map((id) => ({ id, title: id, description: "" }));
}

/** Feld zum Schlüssel; mit `scope` nur, wenn die Einstellung dort gilt. */
export function fieldOf(registry: SettingDef[], key: string, scope?: Scope): SettingField | undefined {
  const def = registry.find((d) => d.key === key);
  return def && (scope === undefined || inScope(def, scope)) ? fieldFromDef(def) : undefined;
}

/** Wert des Servers (ms bzw. Anzahl) in die Einheit der Eingabe, ohne unnötige Nachkommastellen. */
export function toDisplay(field: SettingField, value: number): string {
  const n = value / (field.type === "int" ? UNIT_FACTOR[field.unit] : 1);
  return String(Math.round(n * 100) / 100).replace(".", ",");
}

/** Wert für das Eingabefeld: Zahl in der Einheit der Eingabe, Schalter als `true`/`false` (Wert des versteckten Feldes). */
export function inputValue(field: SettingField, value: SettingValue): string {
  if (field.type === "bool" || field.type === "choice" || typeof value !== "number") return String(value);
  return toDisplay(field, value);
}

/** Wert mit Einheit für Texte: „120 Minuten“, „3“, „aus“; Schalter: „an“ oder „aus“. */
export function formatValue(field: SettingField, value: SettingValue): string {
  if (typeof value === "boolean") return value ? "an" : "aus";
  if (field.type === "bool") return String(value);
  if (field.type === "choice") return field.options.find((o) => o.value === value)?.label ?? String(value);
  if (typeof value === "string") return value;
  if (field.type !== "int") return String(value);
  if (field.zeroMeansOff && value === 0) return "aus";
  const unit = UNIT_LABELS[field.unit];
  return unit === "" ? toDisplay(field, value) : `${toDisplay(field, value)} ${unit}`;
}

export type Parsed = { ok: true; value: SettingValue | null } | { ok: false; error: string };

const TRUE_TEXTS = new Set(["true", "an", "on", "1"]);
const FALSE_TEXTS = new Set(["false", "aus", "off", "0"]);

/**
 * Eingabe → Wert für den Server. Leer = nicht in der UI setzen (`null`, der Wert fällt auf Umgebung/Datei bzw. Standard zurück).
 * Dezimalkomma und -punkt sind erlaubt, bei Minuten und Sekunden auch Bruchteile.
 */
export function parseInput(field: SettingField, raw: string): Parsed {
  if (field.type === "string") {
    if (raw.trim() === "") return { ok: true, value: null };
    if (raw.length > field.maxLength) return { ok: false, error: `${field.label}: höchstens ${field.maxLength} Zeichen.` };
    const reason = field.format === "repo-path" ? validateRepoPath(raw) : null;
    return reason ? { ok: false, error: `${field.label}: ${reason}.` } : { ok: true, value: raw };
  }
  const text = raw.trim().replace(",", ".");
  if (text === "") return { ok: true, value: null };
  if (field.type === "bool") {
    const word = text.toLowerCase();
    if (TRUE_TEXTS.has(word)) return { ok: true, value: true };
    if (FALSE_TEXTS.has(word)) return { ok: true, value: false };
    return { ok: false, error: `${field.label}: Bitte „an“ oder „aus“ wählen.` };
  }
  if (field.type === "choice") {
    const word = raw.trim().toLowerCase();
    return field.options.some((o) => o.value === word) ? { ok: true, value: word } : { ok: false, error: `${field.label}: Bitte eine der Optionen wählen.` };
  }
  if (!/^\d+(\.\d+)?$/.test(text)) return { ok: false, error: `${field.label}: Bitte eine Zahl eingeben.` };
  const n = Number(text);
  if (field.unit === "count" && !Number.isInteger(n)) return { ok: false, error: `${field.label}: Bitte eine ganze Zahl eingeben.` };
  if (n < field.min) return { ok: false, error: `${field.label}: mindestens ${field.min}${field.unit === "count" ? "" : ` ${UNIT_LABELS[field.unit]}`}.` };
  if (field.max !== undefined && n > field.max) return { ok: false, error: `${field.label}: höchstens ${field.max}.` };
  return { ok: true, value: Math.round(n * UNIT_FACTOR[field.unit]) };
}

export interface PatchResult {
  patch: Record<string, unknown>;
  errors: Record<string, string>;
}

/**
 * Body für `PATCH /api/settings` (`scope: "global"`) bzw. für den Registerteil von `PATCH /api/projects/:id/settings`
 * (`scope: "project"`) aus einem Formular. Berücksichtigt nur Felder, die im Formular vorkommen und im Register für den Bereich
 * stehen (Feldname = Schlüssel).
 */
export function patchFromForm(form: FormData, registry: SettingDef[], scope: Scope = "global"): PatchResult {
  const patch: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const [name, raw] of form.entries()) {
    if (typeof raw !== "string") continue;
    const field = fieldOf(registry, name, scope);
    if (!field) continue;
    const parsed = parseInput(field, raw);
    if (!parsed.ok) errors[name] = parsed.error;
    else patch[field.key] = parsed.value;
  }
  return { patch, errors };
}

/** Body für „Zurücksetzen“ eines Werts; `undefined`, wenn der Schlüssel im Bereich unbekannt ist. */
export function resetPatch(registry: SettingDef[], key: string, scope: Scope = "global"): Record<string, unknown> | undefined {
  const field = fieldOf(registry, key, scope);
  return field ? { [field.key]: null } : undefined;
}

export interface Origin {
  /** „in der UI gesetzt“, „für das Projekt gesetzt“, „wie global“, „wirksam beim Worker“, „Standard“ oder „kein Worker gemeldet“ */
  kind: "ui" | "project" | "global" | "worker" | "default" | "no-worker";
  text: string;
}

/** Schlüssel, die der Worker mit `POST /worker/settings` meldet */
const REPORTED_KEYS = ["worker.concurrency", "agent.timeoutMs"] as const;
const isReported = (key: string): key is (typeof REPORTED_KEYS)[number] => (REPORTED_KEYS as readonly string[]).includes(key);

/**
 * Woher ein globaler Wert kommt: zuerst der UI-Wert; sonst der wirksame Wert, den ein Worker gemeldet hat („wirksam beim Worker:
 * 120 Minuten (Standard)“), sonst „kein Worker gemeldet“. Werte ohne Meldung des Workers (z. B. Sicherung) zeigen den Standard.
 */
export function describeOrigin(field: SettingField, view: SettingsView): Origin {
  const entry = view.global[field.key];
  const fallback: SettingValue = view.registry.find((d) => d.key === field.key)?.default ?? 0;
  const ui = entry?.ui ?? null;
  if (ui !== null) return { kind: "ui", text: `in der UI gesetzt: ${formatValue(field, ui)}` };
  const report = latestReport(view.workers);
  const effective = report && isReported(field.key) ? report.effective[field.key] : undefined;
  if (effective) return { kind: "worker", text: `wirksam beim Worker: ${formatValue(field, effective.value)} (${SOURCE_LABELS[effective.source]})` };
  const standard = entry?.default ?? fallback;
  if (!isReported(field.key)) return { kind: "default", text: `Standard: ${formatValue(field, standard)}` };
  return { kind: "no-worker", text: `kein Worker gemeldet (Standard ohne Angabe: ${formatValue(field, standard)})` };
}

/** Woher der wirksame Wert für ein Projekt kommt (Quelle vom Server: Projekt > global > Worker > Standard). */
export function describeProjectOrigin(field: SettingField, entry: Pick<ProjectSettingEntry, "source" | "value" | "workerSource">): Origin {
  const value = formatValue(field, entry.value);
  switch (entry.source) {
    case "project":
      return { kind: "project", text: `für dieses Projekt gesetzt: ${value}` };
    case "global":
      return { kind: "global", text: `wie global (in der UI gesetzt): ${value}` };
    case "worker":
      return { kind: "worker", text: `wirksam beim Worker: ${value}${entry.workerSource ? ` (${SOURCE_LABELS[entry.workerSource]})` : ""}` };
    default:
      return { kind: "default", text: `Standard: ${value}` };
  }
}

/** Die jüngste Meldung eines erreichbaren Workers (ein toter Worker gibt keine Werte vor). */
export const latestReport = (workers: WorkerSettingsReport[]): WorkerSettingsReport | undefined =>
  [...workers].filter((w) => w.reachable).sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))[0];

/**
 * Warnung, wenn das Zeitlimit über der harten Obergrenze des Agent-Plugins liegt: Dann greift die Obergrenze zuerst.
 * `value` ist der Wert, der gelten soll (UI-Wert oder wirksamer Wert des Workers).
 */
export function timeoutWarning(view: SettingsView): string | undefined {
  const field = fieldOf(view.registry, "agent.timeoutMs");
  if (!field) return undefined;
  const report = latestReport(view.workers);
  const max = report?.effective["agent.maxTimeoutMs"];
  const ui = view.global["agent.timeoutMs"]?.ui;
  const value = typeof ui === "number" ? ui : report?.effective["agent.timeoutMs"].value;
  if (max === undefined || max === null || value === undefined || value <= max) return undefined;
  return `Das Zeitlimit (${formatValue(field, value)}) liegt über der Obergrenze des Agent-Plugins (${formatValue(field, max)}, timeoutMs in worker-plugins.json): Es greift die Obergrenze.`;
}

export interface SourceChip {
  label: string;
  /** Farbgruppe: „blue“ nur für Werte aus dem Projekt, sonst „gray“ */
  tone: "blue" | "gray";
}

/** Chip „woher der Wert kommt“. Ein in der UI gesetzter globaler Wert heißt „Global“; ohne Worker-Meldung „unbekannt“. */
export function sourceChip(kind: Origin["kind"]): SourceChip {
  switch (kind) {
    case "project":
      return { label: "Projekt", tone: "blue" };
    case "ui":
    case "global":
      return { label: "Global", tone: "gray" };
    case "worker":
      return { label: "Worker", tone: "gray" };
    case "default":
      return { label: "Standard", tone: "gray" };
    default:
      return { label: "unbekannt", tone: "gray" };
  }
}

/** „Zurücksetzen“ gibt es nur für Werte, die hier selbst gesetzt sind: Projektwert (Projektseite) bzw. UI-Wert (globale Seite). */
export const canReset = (kind: Origin["kind"]): boolean => kind === "project" || kind === "ui";
