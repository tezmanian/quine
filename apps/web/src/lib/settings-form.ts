import type { I18nCtx } from "@/i18n/ctx";
import type { Format } from "@/i18n/format";
import { tOr, type TFunction } from "@/i18n/translate";
import { validateWorkerLines } from "./worker-assignment";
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
  format?:
    | "chat-channels"
    | "glob-list"
    | "host-list"
    | "https-url"
    | "label-list"
    | "liquid-template"
    | "model-name"
    | "path-list"
    | "preview-routes"
    | "repo-path"
    | "schedule-windows"
    | "secret-name"
    | "skill-invoke"
    | "skill-list"
    | "teams-public-url"
    | "time-zone"
    | "worker-list";
  /** Mehrzeiliger Text: Textarea mit Zeichenzähler */
  multiline?: boolean;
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
export function validateRepoPath(value: string, t: TFunction): string | null {
  if (value.length === 0) return t("settings.pathError.empty");
  if (value.length > 200) return t("settings.pathError.tooLong", { max: 200 });
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return t("settings.pathError.control");
  if (value !== value.trim()) return t("settings.pathError.whitespace");
  if (value.includes("\\")) return t("settings.pathError.backslash");
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return t("settings.pathError.absolute");
  if (value.endsWith("/")) return t("settings.pathError.trailingSlash");
  for (const segment of value.split("/")) {
    if (segment === "") return t("settings.pathError.emptySegment");
    if (segment === "." || segment === "..") return t("settings.pathError.dots");
    if (!/^[A-Za-z0-9._-]+$/.test(segment)) return t("settings.pathError.chars");
    if (segment === ".git" || segment === ".quine") return t("settings.pathError.reserved", { segment });
  }
  return null;
}

/** Höchstzahl der Muster in `artifacts.paths` (wie auf dem Server) */
export const MAX_ARTIFACT_GLOBS = 20;

/**
 * Gespiegelt aus `validateArtifactGlobs` des Servers (maßgeblich): eine Zeile je Glob-Muster relativ zum Repo, höchstens 20,
 * Zeichen `A-Za-z0-9._-`, `/`, `*`, `?`; `**` nur als ganzes Segment; kein `..`, nichts Absolutes, kein `.git`/`.quine`.
 * Liefert die Meldung (mit Zeilennummer) oder `null`.
 */
export function validateGlobLines(text: string, t: TFunction): string | null {
  const seen = new Set<string>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const pattern = raw.trim();
    if (pattern === "") continue;
    seen.add(pattern);
    const reason = validateGlob(pattern, t);
    if (reason) return t("settings.globError.line", { line: index + 1, reason });
  }
  return seen.size > MAX_ARTIFACT_GLOBS ? t("settings.globError.count", { max: MAX_ARTIFACT_GLOBS }) : null;
}

function validateGlob(value: string, t: TFunction): string | null {
  if (value.length > 200) return t("settings.pathError.tooLong", { max: 200 });
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return t("settings.pathError.control");
  if (value.includes("\\")) return t("settings.pathError.backslash");
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return t("settings.pathError.absolute");
  if (value.endsWith("/")) return t("settings.pathError.trailingSlash");
  for (const segment of value.split("/")) {
    if (segment === "") return t("settings.pathError.emptySegment");
    if (segment === "." || segment === "..") return t("settings.pathError.dots");
    if (!/^[A-Za-z0-9._\-*?]+$/.test(segment)) return t("settings.globError.chars");
    if (segment.includes("**") && segment !== "**") return t("settings.globError.doubleStar");
    if (segment === ".git" || segment === ".quine") return t("settings.pathError.reserved", { segment });
  }
  return null;
}

/** Zustand eines Schalters im Formular: `""` = nicht gesetzt (Standard), sonst `"true"` / `"false"`; so steht er im versteckten Feld. */
export type BoolState = "" | "true" | "false";

/** Schlüssel der Beschriftung je Zustand neben dem Schalter. */
export const BOOL_STATE_KEYS: Record<BoolState, string> = { "": "settings.state.default", true: "settings.state.on", false: "settings.state.off" };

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

/** Einheit zum Anzeigen hinter dem Wert; eine Anzahl hat keine. */
export const unitLabel = (unit: Unit, t: TFunction): string => (unit === "count" ? "" : t(`settings.unit.${unit}`));
const UNIT_FACTOR: Record<Unit, number> = { count: 1, minutes: 60_000, seconds: 1000 };

/** Quelle eines Werts des Workers: Umgebung, Datei oder Standard. */
export const sourceLabel = (source: SettingSource, t: TFunction): string => t(`settings.source.${source}`);

/**
 * Schlüssel der Texte zu einer Einstellung der Registry. Die Kennung enthält Punkte („agent.timeoutMs“), die `flatten()`
 * (i18n/messages.ts) als Pfadtrenner liest; deshalb wird jeder Punkt der Kennung zu `_`: `settings.agent_timeoutMs.label`,
 * `.description`, `.notYetEffective`, `.options.<wert>`. Fehlt der Schlüssel, gilt der Text des Servers (`tOr`).
 */
export const settingMessageKey = (settingKey: string, part: string): string => `settings.${settingKey.replaceAll(".", "_")}.${part}`;

/** Schlüssel für Titel/Beschreibung eines Abschnitts: `settings.group.<id>.title` bzw. `.description` (ohne Schlüssel: Text des Servers). */
export const groupMessageKey = (sectionId: string, part: "title" | "description"): string => `settings.group.${sectionId}.${part}`;

/** Eintrag des Registers → Feld; Grenzen von der Basiseinheit in die Einheit der Eingabe umgerechnet. */
export function fieldFromDef(def: SettingDef, t: TFunction): SettingField {
  const common = {
    key: def.key,
    label: tOr(t, settingMessageKey(def.key, "label"), def.label),
    description: tOr(t, settingMessageKey(def.key, "description"), def.description),
    ...(def.notYetEffective ? { notYetEffective: tOr(t, settingMessageKey(def.key, "notYetEffective"), def.notYetEffective) } : {}),
    perProject: def.scope !== "global",
    global: def.scope !== "project",
  };
  if (def.type === "bool") return { type: "bool", ...common };
  if (def.type === "string") return { type: "string", maxLength: def.maxLength, ...(def.format ? { format: def.format } : {}), ...(def.multiline ? { multiline: true } : {}), ...common };
  if (def.type === "choice") {
    return {
      type: "choice",
      options: [
        { value: "", label: t("settings.notSetDefault") },
        ...def.options.map((value) => ({ value, label: tOr(t, settingMessageKey(def.key, `options.${value}`), def.optionLabels?.[value] ?? value) })),
      ],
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
export function sectionsFor(view: Pick<SettingsView, "registry" | "sections">, scope: Scope, t: TFunction): SettingsSection[] {
  const known = new Set(view.sections.map((s) => s.id));
  const all = [...view.sections, ...unknownSections(view.registry, known)];
  return all
    .map((section) => ({
      id: section.id,
      title: tOr(t, groupMessageKey(section.id, "title"), section.title),
      description: tOr(t, groupMessageKey(section.id, "description"), section.description),
      fields: view.registry.filter((d) => d.section === section.id && inScope(d, scope)).map((d) => fieldFromDef(d, t)),
    }))
    .filter((section) => section.fields.length > 0);
}

/** Ein Eintrag mit einem Abschnitt, den der Server nicht beschreibt, bleibt sichtbar (Abschnitt mit seiner ID als Titel). */
function unknownSections(registry: SettingDef[], known: Set<string>): { id: string; title: string; description: string }[] {
  const ids = [...new Set(registry.map((d) => d.section))].filter((id) => !known.has(id));
  return ids.map((id) => ({ id, title: id, description: "" }));
}

/** Feld zum Schlüssel; mit `scope` nur, wenn die Einstellung dort gilt. */
export function fieldOf(registry: SettingDef[], key: string, t: TFunction, scope?: Scope): SettingField | undefined {
  const def = registry.find((d) => d.key === key);
  return def && (scope === undefined || inScope(def, scope)) ? fieldFromDef(def, t) : undefined;
}

/** Wert des Servers (ms bzw. Anzahl) in die Einheit der Eingabe, ohne unnötige Nachkommastellen. */
export function toDisplay(field: SettingField, value: number, format: Format): string {
  const n = value / (field.type === "int" ? UNIT_FACTOR[field.unit] : 1);
  // Dezimaltrennzeichen der Sprache, aber ohne Tausendertrennung: Der Wert wird im Eingabefeld wieder gelesen (`parseInput`).
  const separator = format.number(1.5).replace(/\d/g, "").charAt(0) || ".";
  return String(Math.round(n * 100) / 100).replace(".", separator);
}

/** Wert für das Eingabefeld: Zahl in der Einheit der Eingabe, Schalter als `true`/`false` (Wert des versteckten Feldes). */
export function inputValue(field: SettingField, value: SettingValue, format: Format): string {
  if (field.type === "bool" || field.type === "choice" || typeof value !== "number") return String(value);
  return toDisplay(field, value, format);
}

/** Wert mit Einheit für Texte: „120 Minuten“, „3“, „aus“; Schalter: „an“ oder „aus“. */
export function formatValue(field: SettingField, value: SettingValue, { t, format }: I18nCtx): string {
  if (typeof value === "boolean") return t(value ? "settings.state.on" : "settings.state.off");
  if (field.type === "bool") return String(value);
  if (field.type === "choice") return field.options.find((o) => o.value === value)?.label ?? String(value);
  if (typeof value === "string") return value;
  if (field.type !== "int") return String(value);
  if (field.zeroMeansOff && value === 0) return t("settings.state.off");
  const unit = unitLabel(field.unit, t);
  return unit === "" ? toDisplay(field, value, format) : `${toDisplay(field, value, format)} ${unit}`;
}

export type Parsed = { ok: true; value: SettingValue | null } | { ok: false; error: string };

const TRUE_TEXTS = new Set(["true", "an", "on", "1"]);
const FALSE_TEXTS = new Set(["false", "aus", "off", "0"]);

/**
 * Eingabe → Wert für den Server. Leer = nicht in der UI setzen (`null`, der Wert fällt auf Umgebung/Datei bzw. Standard zurück).
 * Dezimalkomma und -punkt sind erlaubt, bei Minuten und Sekunden auch Bruchteile.
 */
export function parseInput(field: SettingField, raw: string, t: TFunction): Parsed {
  const label = field.label;
  if (field.type === "string") {
    // Browser senden Zeilenumbrüche aus Textfeldern als CRLF; gespeichert wird LF (die Zählung stimmt dann mit dem Zähler der UI überein).
    if (field.multiline) raw = raw.replace(/\r\n?/g, "\n");
    if (raw.trim() === "") return { ok: true, value: null };
    if (raw.length > field.maxLength) return { ok: false, error: t("settings.error.maxLength", { label, max: field.maxLength }) };
    if (field.format === "worker-list") {
      const error = validateWorkerLines(raw, t);
      return error ? { ok: false, error } : { ok: true, value: raw };
    }
    if (field.format === "glob-list") {
      const error = validateGlobLines(raw, t);
      return error ? { ok: false, error: t("settings.error.reason", { label, reason: error }) } : { ok: true, value: raw };
    }
    const reason = field.format === "repo-path" ? validateRepoPath(raw, t) : null;
    return reason ? { ok: false, error: t("settings.error.reason", { label, reason }) } : { ok: true, value: raw };
  }
  const text = raw.trim().replace(",", ".");
  if (text === "") return { ok: true, value: null };
  if (field.type === "bool") {
    const word = text.toLowerCase();
    if (TRUE_TEXTS.has(word)) return { ok: true, value: true };
    if (FALSE_TEXTS.has(word)) return { ok: true, value: false };
    return { ok: false, error: t("settings.error.bool", { label }) };
  }
  if (field.type === "choice") {
    const word = raw.trim().toLowerCase();
    return field.options.some((o) => o.value === word) ? { ok: true, value: word } : { ok: false, error: t("settings.error.choice", { label }) };
  }
  if (!/^\d+(\.\d+)?$/.test(text)) return { ok: false, error: t("settings.error.number", { label }) };
  const n = Number(text);
  if (field.unit === "count" && !Number.isInteger(n)) return { ok: false, error: t("settings.error.integer", { label }) };
  if (n < field.min) return { ok: false, error: t("settings.error.min", { label, min: `${field.min}${field.unit === "count" ? "" : ` ${unitLabel(field.unit, t)}`}` }) };
  if (field.max !== undefined && n > field.max) return { ok: false, error: t("settings.error.max", { label, max: field.max }) };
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
export function patchFromForm(form: FormData, registry: SettingDef[], t: TFunction, scope: Scope = "global"): PatchResult {
  const patch: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const [name, raw] of form.entries()) {
    if (typeof raw !== "string") continue;
    const field = fieldOf(registry, name, t, scope);
    if (!field) continue;
    const parsed = parseInput(field, raw, t);
    if (!parsed.ok) errors[name] = parsed.error;
    else patch[field.key] = parsed.value;
  }
  return { patch, errors };
}

/** Body für „Zurücksetzen“ eines Werts; `undefined`, wenn der Schlüssel im Bereich unbekannt ist. */
export function resetPatch(registry: SettingDef[], key: string, scope: Scope = "global"): Record<string, unknown> | undefined {
  const def = registry.find((d) => d.key === key);
  return def && inScope(def, scope) ? { [def.key]: null } : undefined;
}

export interface Origin {
  /** „in der UI gesetzt“, „für das Projekt gesetzt“, „wie global“, „wirksam beim Worker“, „Standard“ oder „kein Worker gemeldet“ */
  kind: "ui" | "project" | "global" | "worker" | "default" | "no-worker";
  text: string;
}

/** Globale Schlüssel, die der Worker mit `POST /worker/settings` meldet (die Kapazität gilt je Worker, nicht global) */
const REPORTED_KEYS = ["agent.timeoutMs"] as const;
const isReported = (key: string): key is (typeof REPORTED_KEYS)[number] => (REPORTED_KEYS as readonly string[]).includes(key);

/**
 * Woher ein globaler Wert kommt: zuerst der UI-Wert; sonst der wirksame Wert, den ein Worker gemeldet hat („wirksam beim Worker:
 * 120 Minuten (Standard)“), sonst „kein Worker gemeldet“. Werte ohne Meldung des Workers (z. B. Sicherung) zeigen den Standard.
 */
export function describeOrigin(field: SettingField, view: SettingsView, ctx: I18nCtx): Origin {
  const { t } = ctx;
  const value = (v: SettingValue) => formatValue(field, v, ctx);
  const entry = view.global[field.key];
  const fallback: SettingValue = view.registry.find((d) => d.key === field.key)?.default ?? 0;
  const ui = entry?.ui ?? null;
  if (ui !== null) return { kind: "ui", text: t("settings.origin.ui", { value: value(ui) }) };
  const report = latestReport(view.workers);
  const effective = report && isReported(field.key) ? report.effective[field.key] : undefined;
  if (effective) return { kind: "worker", text: t("settings.origin.workerWithSource", { value: value(effective.value), source: sourceLabel(effective.source, t) }) };
  const standard = entry?.default ?? fallback;
  if (!isReported(field.key)) return { kind: "default", text: t("settings.origin.default", { value: value(standard) }) };
  return { kind: "no-worker", text: t("settings.origin.noWorker", { value: value(standard) }) };
}

/** Woher der wirksame Wert für ein Projekt kommt (Quelle vom Server: Projekt > global > Worker > Standard). */
export function describeProjectOrigin(field: SettingField, entry: Pick<ProjectSettingEntry, "source" | "value" | "workerSource">, ctx: I18nCtx): Origin {
  const { t } = ctx;
  const value = formatValue(field, entry.value, ctx);
  switch (entry.source) {
    case "project":
      return { kind: "project", text: t("settings.origin.project", { value }) };
    case "global":
      return { kind: "global", text: t("settings.origin.global", { value }) };
    case "worker":
      return { kind: "worker", text: entry.workerSource ? t("settings.origin.workerWithSource", { value, source: sourceLabel(entry.workerSource, t) }) : t("settings.origin.worker", { value }) };
    default:
      return { kind: "default", text: t("settings.origin.default", { value }) };
  }
}

/** Die jüngste Meldung eines erreichbaren Workers (ein toter Worker gibt keine Werte vor). */
export const latestReport = (workers: WorkerSettingsReport[]): WorkerSettingsReport | undefined =>
  [...workers].filter((w) => w.reachable).sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))[0];

/**
 * Warnung, wenn das Zeitlimit über der harten Obergrenze des Agent-Plugins liegt: Dann greift die Obergrenze zuerst.
 * `value` ist der Wert, der gelten soll (UI-Wert oder wirksamer Wert des Workers).
 */
export function timeoutWarning(view: SettingsView, ctx: I18nCtx): string | undefined {
  const field = fieldOf(view.registry, "agent.timeoutMs", ctx.t);
  if (!field) return undefined;
  const report = latestReport(view.workers);
  const max = report?.effective["agent.maxTimeoutMs"];
  const ui = view.global["agent.timeoutMs"]?.ui;
  const value = typeof ui === "number" ? ui : report?.effective["agent.timeoutMs"].value;
  if (max === undefined || max === null || value === undefined || value <= max) return undefined;
  return ctx.t("settings.timeoutWarning", { value: formatValue(field, value, ctx), max: formatValue(field, max, ctx) });
}

export interface SourceChip {
  label: string;
  /** Farbgruppe: „blue“ nur für Werte aus dem Projekt, sonst „gray“ */
  tone: "blue" | "gray";
}

/** Chip „woher der Wert kommt“. Ein in der UI gesetzter globaler Wert heißt „Global“; ohne Worker-Meldung „unbekannt“. */
export function sourceChip(kind: Origin["kind"], t: TFunction): SourceChip {
  switch (kind) {
    case "project":
      return { label: t("settings.chip.project"), tone: "blue" };
    case "ui":
    case "global":
      return { label: t("settings.chip.global"), tone: "gray" };
    case "worker":
      return { label: t("settings.chip.worker"), tone: "gray" };
    case "default":
      return { label: t("settings.chip.default"), tone: "gray" };
    default:
      return { label: t("settings.chip.unknown"), tone: "gray" };
  }
}

/** „Zurücksetzen“ gibt es nur für Werte, die hier selbst gesetzt sind: Projektwert (Projektseite) bzw. UI-Wert (globale Seite). */
export const canReset = (kind: Origin["kind"]): boolean => kind === "project" || kind === "ui";

/**
 * Version der Werte eines Formulars der Einstellungen (je Zeile Schlüssel, Wert, gesetzt; dazu `extra`, z. B. die Projektfelder).
 * Sie dient als `key` des Formulars: Ändern sich die Server-Werte (nach Speichern, Zurücksetzen), baut React die unkontrollierten
 * Felder (`defaultValue`), den Dreifach-Schalter und den Zeichenzähler neu auf, statt die zurückgesetzten alten Werte zu behalten.
 */
export function settingsVersion(sections: { id: string; rows: { key: string; value: string; isSet: boolean }[] }[], extra: unknown = null): string {
  return JSON.stringify([sections.map((s) => [s.id, s.rows.map((r) => [r.key, r.value, r.isSet])]), extra]);
}

/**
 * Welche Version des Formulars (`key`) gilt? Neue Server-Werte (nach Speichern, Zurücksetzen, Live-Refresh, anderer Nutzer) bauen
 * das Formular nur dann neu auf, wenn seit dem letzten Absenden nichts eingegeben wurde; sonst bleibt die angezeigte Version stehen
 * und die Eingabe erhalten. Beim nächsten Absenden (dirty = false) wird die neueste Version übernommen.
 */
export function appliedFormVersion(applied: string, incoming: string, dirty: boolean): string {
  return incoming === applied || dirty ? applied : incoming;
}
