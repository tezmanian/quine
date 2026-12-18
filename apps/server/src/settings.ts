import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_BRANCH_TEMPLATE, SAMPLE_BRANCH_VARS, validateTemplate } from "@quine/core";
import type { Id, Logger } from "@quine/plugin-sdk";
import type { Actor } from "./auth.js";
import { AUDIT_FORMATS, SEVERITIES } from "./audit-parsers.js";
import { GROUPINGS, validateLabelList } from "./audit-tickets.js";
import { ApiError } from "./errors.js";
import { MAX_SCHEDULE_WINDOWS_LENGTH, SCHEDULE_APPLY_TO, isValidTimeZone, parseWindows, resolveTimeZone, validateWindows, type ScheduleApplyTo, type ScheduleConfig } from "./schedule.js";
import { HISTORY_KEY_PREFIX, clipHistoryValue, type HistoryEntry, type SettingsHistory } from "./settings-history.js";

/**
 * Einstellungen in der Web-UI (Entscheidung 0019, Baustein B; Register: Entscheidung 0021, Baustein A).
 *
 * `<dataDir>/settings.json` enthält **nur** die in der UI gesetzten Werte; nur der Server schreibt (atomar). Format:
 * `global.<schlüssel>` und `projects.<id>.<schlüssel>`. Umgebung und `worker-plugins.json` des Workers kennt der Server nicht:
 * Den wirksamen Wert bildet der Worker selbst (UI-Wert > eigene Umgebung/Datei > Standard) und meldet ihn mit
 * `POST /worker/settings`; der Server hält die letzte Meldung je Worker nur im Arbeitsspeicher.
 *
 * Vorrang je Projekt: Projektwert > globaler UI-Wert > Wert des Workers > Standard. Bei Einstellungen nur mit Bereich
 * `project` entfällt der globale Wert.
 */

export type SettingScope = "global" | "project" | "both";
/** Einheit der Eingabe in der UI; gespeichert wird immer die Basiseinheit (Anzahl bzw. Millisekunden). */
export type SettingUnit = "count" | "minutes" | "seconds";

/** Wert einer Einstellung: Zahl (`int`), Wahrheitswert (`bool`), Text (`string`) oder eine von festen Optionen (`choice`) */
export type SettingValue = number | boolean | string;

interface BaseDef {
  key: string;
  scope: SettingScope;
  label: string;
  description: string;
  /** `id` eines Abschnitts aus `SECTIONS` */
  section: string;
  /** Der Wert wird gespeichert, wirkt aber noch nicht (Hinweis an der Eingabe) */
  notYetEffective?: string;
}

/** Zahl in der Basiseinheit */
export interface IntSettingDef extends BaseDef {
  type: "int";
  min: number;
  max?: number;
  /** Standard, wie der Worker ihn anwendet */
  default: number;
  unit: SettingUnit;
  /** Wert 0 bedeutet „aus“ */
  zeroMeansOff?: boolean;
  schema: z.ZodType<number>;
}

/** Schalter: `true` = an. Ohne Einheit und Grenzen. */
export interface BoolSettingDef extends BaseDef {
  type: "bool";
  default: boolean;
  schema: z.ZodType<boolean>;
}

/** Formate von Text-Einstellungen: ein Wert je Zeile, alphabetisch (Spiegel: `apps/web/src/lib/types.ts`, `settings-form.ts`). */
export type StringFormat =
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

/** Prüffunktion je Format: Grund der Ablehnung oder `null`. Neues Format = ein Eintrag hier (alphabetisch) und eine Zeile in `StringFormat`. */
export const FORMAT_VALIDATORS: Record<StringFormat, (value: string) => string | null> = {
  "chat-channels": validateChatChannels,
  "glob-list": validateArtifactGlobs,
  "host-list": validateHostList,
  "https-url": validateHttpsUrl,
  "label-list": validateLabelList,
  "liquid-template": (value) => validateTemplate(value, SAMPLE_BRANCH_VARS as unknown as Record<string, unknown>),
  "model-name": validateModelName,
  "path-list": validatePathList,
  "preview-routes": validatePreviewRoutes,
  "repo-path": validateRepoPath,
  "schedule-windows": validateWindows,
  "secret-name": validateSecretName,
  "skill-invoke": validateSkillInvoke,
  "skill-list": validateSkillList,
  "teams-public-url": validateTeamsPublicUrl,
  "time-zone": (value) => (value === "" || isValidTimeZone(value) ? null : "keine gültige Zeitzone (IANA-Name, z. B. Europe/Berlin)"),
  "worker-list": validateWorkerList,
};

/** Text; mit `format: "repo-path"` ein streng geprüfter Pfad im Repo (`validateRepoPath`). */
export interface StringSettingDef extends BaseDef {
  type: "string";
  default: string;
  maxLength: number;
  format?: StringFormat;
  /** Mehrzeiliger Text (Textarea in der UI); nicht getrimmt oder verändert */
  multiline?: boolean;
  schema: z.ZodType<string>;
}

/** Auswahl aus festen Optionen (Text); der Wert muss eine der Optionen sein */
export interface ChoiceSettingDef extends BaseDef {
  type: "choice";
  options: readonly string[];
  /** Beschriftung je Option für die UI (Schlüssel = Option) */
  optionLabels?: Readonly<Record<string, string>>;
  default: string;
  schema: z.ZodType<string>;
}

/**
 * Ein Eintrag im Register der Einstellungen. Eine neue Einstellung braucht nur einen Eintrag: Prüfung (zod), Standard,
 * `GET /api/settings`, `GET`/`PATCH /api/projects/:id/settings` und das Formular der Web-UI folgen daraus. Das Schema wird aus
 * `min`/`max` gebaut (`intSetting`) oder ist ein Wahrheitswert (`boolSetting`); so stammen Prüfung und Grenzen der UI aus einer Quelle.
 */
export type SettingDef = IntSettingDef | BoolSettingDef | StringSettingDef | ChoiceSettingDef;

/** Ein Eintrag ohne Schema, wie die API ihn ausliefert */
export type PublicSettingDef = Omit<IntSettingDef, "schema"> | Omit<BoolSettingDef, "schema"> | Omit<StringSettingDef, "schema"> | Omit<ChoiceSettingDef, "schema">;

export interface SettingsSectionDef {
  id: string;
  title: string;
  description: string;
}

export const SECTIONS: readonly SettingsSectionDef[] = [
  {
    id: "worker",
    title: "Worker und Agent",
    description:
      "Gilt für alle Worker; Änderungen wirken ohne Neustart (der Worker fragt mindestens jede Minute und vor jedem Abholen eines Jobs). Die Zahl gleichzeitiger Jobs stellst du je Worker auf der Seite „Worker“ ein.",
  },
  { id: "snapshot", title: "Sicherung", description: "Zwischenstände laufender Aufgaben sichern, damit nach einem Abbruch nichts verloren geht. Übrig gebliebene Sicherungs-Branches räumt Quine nach einer Frist täglich auf." },
  { id: "runs", title: "Aufbewahrung der Läufe", description: "Wie lange Quine den Verlauf (Log), den Patch und die Dateieinträge abgeschlossener Läufe behält. Die Lauf-Zeile in der Datenbank bleibt; ein täglicher Abgleich löscht nur die Dateien." },
  { id: "audit", title: "Audit-Log", description: "Wer was geändert oder ausgelöst hat. Quine speichert nie Werte von Geheimnissen; ein täglicher Abgleich löscht Einträge nach der Frist." },
  { id: "checks", title: "Prüfungen vor dem Push", description: "Ob und wie streng Tests und Typecheck vor dem Push laufen (lokal in der Sandbox statt erst in der CI)." },
  { id: "quality", title: "Qualitäts-Scorecard", description: "Zusätzliche Prüfungen je Pull Request (Abdeckung, Warnungen, Bundle-Größe, Abhängigkeiten, Doku) mit Ampel am PR und Gesundheitswert je Projekt. Standard: aus. Stufe block sperrt den Auto-Merge." },
  { id: "sandbox", title: "Vorbereitung der Sandbox", description: "Ein Befehl, der vor dem Agent in der Sandbox läuft, z. B. um Abhängigkeiten zu installieren." },
  { id: "artifacts", title: "Artefakte", description: "Dateien, die ein Lauf erzeugt (z. B. Playwright-Berichte, Screenshots, Coverage): Der Worker sammelt sie nach den Prüfungen aus dem Klon und lädt sie zum Server hoch. Download nur als Datei oder ZIP, nie inline. Aufbewahrung wie der Verlauf." },
  { id: "preview", title: "Vorschau je PR", description: "Bei Änderungen an einer Web-Oberfläche startet der Worker den gebauten Stand kurz in der Sandbox (nur lokal, ohne Secrets, ohne Netz nach außen) und hängt Screenshots der betroffenen Seiten an die Aufgabe. Standard: aus. Screenshots können Geheimnisse zeigen, die Quine nicht kennt." },
  { id: "ci", title: "CI und Reparatur", description: "Wie Quine mit roter CI im eigenen Pull Request umgeht (Entscheidung 0022)." },
  { id: "security", title: "Sicherheit", description: "Prüfung der Änderungen auf Secrets, bevor der Worker pusht (Entscheidung 0011)." },
  { id: "deps", title: "Abhängigkeiten", description: "Wann Quine eine Aufgabe plant, die auf andere Aufgaben oder Tickets wartet (Entscheidung 0020)." },
  { id: "decisions", title: "Entscheidungen", description: "Festlegungen des Betreibers im Repo festhalten (Entscheidung 0021, Baustein B)." },
  { id: "tickets", title: "Tickets", description: "Was Quine am Ticket im Ticketsystem selbst setzt: den Typ und den nativen Status (z. B. GitHub: Todo, In progress, In review, Done)." },
  { id: "review", title: "Review durch den Agenten", description: "Ein Agent prüft den Pull Request, bevor ein Mensch ihn sieht (Entscheidung 0022, Baustein C)." },
  { id: "usage", title: "Kosten", description: "Anzeige und Zusammenfassung der Kosten je Aufgabe (Entscheidung 0035). Es sind Schätzungen zum API-Preis; im Abo wird nichts abgerechnet." },
  {
    id: "planning",
    title: "Planung mit Prüfern",
    description:
      "Prüfer bewerten den Plan, bevor er zur Freigabe geht, und geben ihn ab einem Schwellwert automatisch frei (Entscheidung 0029, Baustein C). Standard: aus.",
  },
  {
    id: "models",
    title: "Modelle",
    description:
      "Welches Modell und welchen Aufwand der Agent je Rolle nutzt. Je Projekt, global als Vorschlag (Vorrang: Projekt, dann global, dann QUINE_MODEL/QUINE_EFFORT des Workers, dann Standard des Agents). Kosten und Limits deines Abos hängen am Modell; ein Name, den dein Abo nicht kennt, scheitert erst beim Lauf. Empfehlung: ein starkes Modell für Planer und Plan-Prüfer, ein schnelleres für den Reviewer.",
  },
  {
    id: "prompts",
    title: "Prompts",
    description:
      "Projektteil der Prompts je Rolle (Entscheidung 0029, Baustein A). Der Prompt besteht aus dem festen Rahmen, dem Teil aus .quine/prompts/<rolle>.md im Standard-Branch und diesem Text. Der Text kann Regeln ergänzen, aber den Rahmen nicht aufheben.",
  },
  {
    id: "skills",
    title: "Skills",
    description:
      "Welche Skills aus .claude/skills/ im Standard-Branch der Agent je Rolle sehen darf (Entscheidung 0029, Baustein B). Skills aus dem PR-Branch gelten nie; Skripte darin laufen nur in der Sandbox.",
  },
  {
    id: "learning",
    title: "Projektwissen",
    description:
      "Quine sammelt Ablehnungen, Review-Befunde, Änderungswünsche, CI-Ursachen und Abbrüche des Projekts und schlägt daraus Regeln als Pull Request für .quine/learnings.md vor (Entscheidung 0033, Baustein A). Freigegebene Regeln gehen als Daten in die Prompts; sie heben feste Regeln nie auf.",
  },
  {
    id: "analyzer",
    title: "Analyse (Vorschläge)",
    description:
      "Ein Analyzer-Plugin liest das Repo und schlägt Aufgaben mit Nachweisen vor (Entscheidung 0043, Baustein C). Standard: aus. Nur Modus clean-room (Beschreibungen, keine Code-Ausschnitte). Der Lauf startet nur von Hand; aus einem Vorschlag wird erst durch Bestätigen eines Menschen eine Aufgabe.",
  },
  {
    id: "automations",
    title: "Automatisierungen",
    description:
      "Je Projekt prüfen Automatisierungen auf einen Auslöser hin (Zeitplan oder nach Merge auf main) mit einem Befehl des Projekts in der Sandbox, ohne Zugangsdaten und mit Zeitlimit (Entscheidung 0047, Baustein A). Standard: aus. Es gibt keinen eingebauten Befehl; die Automatisierungen selbst werden je Projekt angelegt.",
  },
  {
    id: "owners",
    title: "Zuständigkeit (CODEOWNERS)",
    description:
      "Quine liest CODEOWNERS des Standard-Branches und weiß, wem welcher Teil gehört. Standard: aus. Die Zuordnung zu Benutzern läuft über die Ticket-Logins (Entscheidung 0038); Rechte ändern sich dadurch nie.",
  },
  {
    id: "merge",
    title: "Mergen",
    description: "Quine mergt Pull Requests selbst, wenn alle Voraussetzungen erfüllt sind (Entscheidung 0030). Erst zusammen mit dem Review-Agenten und erzwungenen Prüfungen einschalten.",
  },
  {
    id: "workers",
    title: "Worker",
    description:
      "Auf welchen Workern die Aufgaben dieses Projekts laufen dürfen. Ohne Eintrag darf jeder Worker. Die Kennung stellt der Worker mit QUINE_WORKER_ID ein; ohne sie ändert sie sich bei jedem Neustart.",
  },
  {
    id: "schedule",
    title: "Betriebszeit",
    description:
      "Zeitfenster, in denen Quine neue Läufe für dieses Projekt startet (z. B. teure Läufe nachts). Außerhalb der Fenster wartet die Aufgabe in der Warteschlange; laufende Läufe laufen zu Ende. Ohne Fenster: immer.",
  },
  { id: "board", title: "Board", description: "Welche erledigten Aufgaben das Board noch zeigt und wie viele Karten je Spalte; der Rest steht im Archiv." },
  {
    id: "mcp",
    title: "MCP-Zugang",
    description: "Zugang für MCP-Clients (z. B. ein Connector in Claude) unter /mcp, nur mit persönlichem API-Token (Entscheidung 0032). Standard: aus.",
  },
  { id: "scm", title: "Branches", description: "Wie Quine die Branches seiner Pull Requests benennt (Vorlage mit LiquidJS)." },
  {
    id: "chat",
    title: "Chat (Aufgaben aus dem Chat)",
    description:
      "Aufgaben geben, Rückfragen beantworten und Pläne freigeben aus einem Chat-Dienst heraus (Entscheidung 0042, Baustein A; Dienste: Telegram, Discord). Standard: aus. Nur Chat-Konten, die an einen Quine-Benutzer gebunden sind, dürfen etwas auslösen; es gelten die Rechte des Benutzers im Projekt. Kein Merge, kein Push, keine Einstellungen aus dem Chat.",
  },
  {
    id: "plugins",
    title: "Plugin-Verwaltung",
    description: "Verbindungstest für die Plugins zu Gitea und GitLab in der Plugin-Verwaltung (Entscheidung 0041, Baustein E). Standard: aus.",
  },
  {
    id: "auth-oidc",
    title: "Anmeldung über OIDC",
    description:
      "Einmalige Anmeldung über einen OIDC-Anbieter (Entscheidung 0044). Standard: aus. Änderungen wirken erst nach einem Neustart des Servers. OIDC_CLIENT_ID und OIDC_CLIENT_SECRET stehen nur in der .env oder im Tresor, nie hier.",
  },
];

type IntInput = Omit<IntSettingDef, "schema" | "type"> & { messages?: { int?: string; min?: string; max?: string } };

/** Ganzzahl-Einstellung: baut das zod-Schema aus den Grenzen und (deutschen) Meldungen. */
export function intSetting({ messages, ...def }: IntInput): IntSettingDef {
  let schema = z
    .number({ invalid_type_error: `${def.key} muss eine Zahl sein` })
    .int(messages?.int ?? `${def.key} muss eine ganze Zahl sein`)
    .min(def.min, messages?.min ?? `${def.key} muss mindestens ${def.min} sein`);
  if (def.max !== undefined) schema = schema.max(def.max, messages?.max ?? `${def.key} darf höchstens ${def.max} sein`);
  return { ...def, type: "int", schema };
}

type BoolInput = Omit<BoolSettingDef, "schema" | "type"> & { messages?: { bool?: string } };

/** Schalter: nur `true` oder `false` (kein Text, keine Zahl), mit deutscher Meldung. */
export function boolSetting({ messages, ...def }: BoolInput): BoolSettingDef {
  const message = messages?.bool ?? `${def.key} muss true oder false sein`;
  return { ...def, type: "bool", schema: z.boolean({ invalid_type_error: message, required_error: message }) };
}

export const MAX_REPO_PATH_LENGTH = 200;
/** Höchstlänge der Prompt-Texte (`prompts.<rolle>`) */
export const MAX_PROMPT_LENGTH = 8000;
/** Höchstlänge der Skill-Einstellungen (`skills.<rolle>`) */
export const MAX_SKILLS_LENGTH = 1000;
/** Gültiger Skill-Name (Ordnername unter `.claude/skills/`); gespiegelt im Worker und im Agent-Plugin */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Ein Eintrag der Skill-Liste: Name mit optionaler Quelle (`quine:<name>` Sammlung, `repo:<name>` Repo; ohne Präfix gilt Repo vor Sammlung) */
export function skillRefOf(part: string): { name: string; source?: "quine" | "repo" } {
  const m = /^(quine|repo):(.*)$/.exec(part);
  return m ? { name: m[2] as string, source: m[1] as "quine" | "repo" } : { name: part };
}

/**
 * Form von `skills.<rolle>`: `all`, `none` oder eine Komma-Liste gültiger Skill-Namen. Unbekannte Namen sind erlaubt
 * (der Server kennt das Repo nicht). Liefert die Meldung oder `null`.
 */
export function validateSkillList(value: string): string | null {
  const text = value.trim();
  if (text === "") return "Der Wert darf nicht leer sein (all, none oder eine Liste von Skill-Namen)";
  const parts = text.split(",").map((p) => p.trim());
  if (parts.some((p) => p === "")) return "Die Liste darf keine leeren Einträge enthalten";
  if (parts.length === 1 && (parts[0] === "all" || parts[0] === "none")) return null;
  for (const part of parts) {
    if (part === "all" || part === "none") return "all und none gelten nur allein";
    if (!SKILL_NAME.test(skillRefOf(part).name)) return `Ungültiger Skill-Name: ${JSON.stringify(part.slice(0, 40))}`;
  }
  return null;
}

/** Höchstzahl der Namen in `skills.<rolle>.invoke` */
export const MAX_SKILL_INVOKE = 10;

/**
 * Form von `skills.<rolle>.invoke`: leer (kein Aufruf) oder eine Komma-Liste gültiger Skill-Namen (ohne `all`/`none`, ohne Präfix
 * `quine:`/`repo:`, ohne Duplikate, höchstens 10 Namen). Liefert die Meldung oder `null`.
 */
export function validateSkillInvoke(value: string): string | null {
  if (value.trim() === "") return null;
  const parts = value.split(",").map((p) => p.trim());
  if (parts.some((p) => p === "")) return "Die Liste darf keine leeren Einträge enthalten";
  for (const part of parts) {
    if (part === "all" || part === "none") return "all und none sind hier nicht erlaubt (nur Skill-Namen)";
    if (!SKILL_NAME.test(part)) return `Ungültiger Skill-Name: ${JSON.stringify(part.slice(0, 40))}`;
  }
  if (new Set(parts).size !== parts.length) return "Ein Skill steht doppelt in der Liste";
  if (parts.length > MAX_SKILL_INVOKE) return `Höchstens ${MAX_SKILL_INVOKE} Skills`;
  return null;
}

/** Höchstzahl der Ordner in `skills.paths` */
export const MAX_SKILL_PATHS = 5;
export const DEFAULT_SKILL_PATHS = ".claude/skills, .agents/skills";

/** Komma-Liste von Repo-Pfaden (`skills.paths`) → Pfade (getrimmt, ohne Duplikate, Reihenfolge bleibt) */
export function parsePathList(value: string): string[] {
  return [...new Set(value.split(",").map((p) => p.trim()).filter((p) => p !== ""))];
}

/** Prüft `skills.paths`: nicht leer, höchstens ${MAX_SKILL_PATHS} Ordner, jeder ein gültiger relativer Repo-Pfad (kein `..`). Liefert die Meldung oder `null`. */
export function validatePathList(value: string): string | null {
  const parts = value.split(",").map((p) => p.trim());
  if (parts.some((p) => p === "")) return "Die Liste darf keine leeren Einträge enthalten";
  if (new Set(parts).size !== parts.length) return "Ein Ordner steht doppelt in der Liste";
  if (parts.length > MAX_SKILL_PATHS) return `Höchstens ${MAX_SKILL_PATHS} Ordner`;
  for (const part of parts) {
    const reason = validateRepoPath(part);
    if (reason) return `${JSON.stringify(part.slice(0, 40))}: ${reason}`;
  }
  return null;
}

/** Gültige Worker-Kennung (gleiche Regel wie `workerId` der Meldung) */
export const WORKER_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
export const WORKER_ID_MESSAGE = "Ungültige Worker-Kennung (1 bis 100 Zeichen: A-Z, a-z, 0-9, _ und -)";
/** Höchstzahl der Kennungen in `workers.allowed` und Höchstlänge des Textes */
export const MAX_ALLOWED_WORKERS = 50;
export const MAX_ALLOWED_WORKERS_LENGTH = 5200;

/** Zeilenliste `workers.allowed` → Kennungen: Zeilen trimmen, leere und doppelte weg (Reihenfolge bleibt). */
export function parseAllowedWorkers(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const id = line.trim();
    if (id !== "" && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Erlaubte Modellnamen (`agent.model.<rolle>`). Duplikat der Regel `MODEL` in `plugins/agent-claude-code/src/args.ts` (kein Import über
 * die Paketgrenze); weicht sie ab, scheitert der Agent erst beim Lauf. Leer ist erlaubt (= Standard des Agents).
 */
export const AGENT_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;
export const MAX_MODEL_LENGTH = 128;

/** Prüft einen Modellnamen; liefert die Meldung oder `null` (leer ist gültig). */
export function validateModelName(value: string): string | null {
  if (value === "") return null;
  return AGENT_MODEL_PATTERN.test(value) ? null : "Der Modellname darf nur A-Z, a-z, 0-9 und . _ : [ ] - enthalten, muss mit Buchstabe oder Ziffer beginnen und höchstens 128 Zeichen lang sein";
}

/** Prüft die Zeilenliste von `workers.allowed`: jede nicht leere Zeile eine gültige Kennung. Liefert die Meldung (mit Zeilennummer) oder `null`. */
export function validateWorkerList(value: string): string | null {
  for (const [index, line] of value.split(/\r?\n/).entries()) {
    const id = line.trim();
    if (id !== "" && !WORKER_ID_PATTERN.test(id)) return `Zeile ${index + 1}: ${WORKER_ID_MESSAGE}`;
  }
  if (parseAllowedWorkers(value).length > MAX_ALLOWED_WORKERS) return `Höchstens ${MAX_ALLOWED_WORKERS} Worker je Projekt`;
  return null;
}

/**
 * Strenge Prüfung eines Pfads im Repo (relativ, nur `/`, Zeichen `A-Za-z0-9._-`). Lehnt ab, normalisiert nicht.
 * Liefert die Meldung (Grund) oder `null`, wenn der Pfad gültig ist. Gespiegelt in Worker und Web.
 */
export function validateRepoPath(value: string): string | null {
  if (value.length === 0) return "Der Pfad darf nicht leer sein";
  if (value.length > MAX_REPO_PATH_LENGTH) return `Der Pfad darf höchstens ${MAX_REPO_PATH_LENGTH} Zeichen lang sein`;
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

/** Höchstzahl der Muster in `artifacts.paths` und Höchstlänge des Textes */
export const MAX_ARTIFACT_GLOBS = 20;
export const MAX_ARTIFACT_GLOBS_LENGTH = 2000;
const MAX_ARTIFACT_GLOB_LENGTH = 200;

/** Zeilenliste `artifacts.paths` → Muster: Zeilen trimmen, leere und doppelte weg (Reihenfolge bleibt). */
export function parseArtifactGlobs(text: string): string[] {
  return parseAllowedWorkers(text);
}

/**
 * Prüft `artifacts.paths`: eine Zeile je Glob-Muster relativ zum Repo, höchstens 20. Erlaubt sind A-Za-z0-9._- und /, dazu
 * * , ? und ** (nur als ganzes Segment). Kein ..-/.-Segment, nichts Absolutes, kein .git/.quine, keine Backslashes oder
 * Steuerzeichen. Lehnt ab, normalisiert nicht. Liefert die Meldung (mit Zeilennummer) oder null. Gespiegelt im Worker und im Web.
 */
export function validateArtifactGlobs(value: string): string | null {
  for (const [index, raw] of value.split(/\r?\n/).entries()) {
    if (raw.trim() === "") continue;
    const reason = validateArtifactGlob(raw.trim());
    if (reason) return `Zeile ${index + 1}: ${reason}`;
  }
  if (parseArtifactGlobs(value).length > MAX_ARTIFACT_GLOBS) return `Höchstens ${MAX_ARTIFACT_GLOBS} Muster`;
  return null;
}

/** Prüft ein einzelnes Muster; liefert die Meldung oder null. */
export function validateArtifactGlob(pattern: string): string | null {
  if (pattern.length > MAX_ARTIFACT_GLOB_LENGTH) return `Das Muster darf höchstens ${MAX_ARTIFACT_GLOB_LENGTH} Zeichen lang sein`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(pattern)) return "Das Muster darf keine Steuerzeichen enthalten";
  if (pattern.includes("\\")) return "Das Muster darf nur / als Trenner verwenden (kein \\)";
  if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern)) return "Das Muster muss relativ zum Repo sein";
  if (pattern.endsWith("/")) return "Das Muster darf nicht mit / enden";
  for (const segment of pattern.split("/")) {
    if (segment === "") return "Das Muster darf keine leeren Segmente enthalten";
    if (segment === "." || segment === "..") return "Das Muster darf kein . oder .. enthalten";
    if (!/^[A-Za-z0-9._\-*?]+$/.test(segment)) return "Das Muster darf nur die Zeichen A-Z, a-z, 0-9, . _ - / * ? enthalten";
    if (segment.includes("**") && segment !== "**") return "** ist nur als ganzes Segment erlaubt";
    if (segment === ".git" || segment === ".quine") return `Das Muster darf kein Segment ${segment} enthalten`;
  }
  return null;
}

/** Grenzen von `preview.routes` */
export const MAX_PREVIEW_ROUTE_LINES = 30;
export const MAX_PREVIEW_ROUTES_LENGTH = 3000;
export const MAX_PREVIEW_PATHS_PER_LINE = 10;
const MAX_PREVIEW_PATH_LENGTH = 200;

/** Prüft einen Routen-Pfad der Vorschau (`/foo`, `/foo?x=1`): nur lokal, kein Schema/Host, kein `..`. Liefert die Meldung oder null. */
export function validatePreviewPath(path: string): string | null {
  if (path.length > MAX_PREVIEW_PATH_LENGTH) return `Der Pfad darf höchstens ${MAX_PREVIEW_PATH_LENGTH} Zeichen lang sein`;
  if (!path.startsWith("/")) return "Der Pfad muss mit / beginnen";
  if (path.startsWith("//")) return "Der Pfad darf nicht mit // beginnen";
  if (path.includes("..")) return "Der Pfad darf kein .. enthalten";
  if (!/^\/[A-Za-z0-9._~\-/%=&?+]*$/.test(path)) return "Der Pfad darf nur die Zeichen A-Z, a-z, 0-9, . _ ~ - / % = & ? + enthalten";
  return null;
}

/** Eine Zeile von `preview.routes`: `/pfad` oder `Datei-Muster => /pfad, /pfad2` */
export interface PreviewRouteLine {
  pattern?: string;
  paths: string[];
}

/** Zerlegt eine Zeile; liefert die Zeile oder eine Meldung. */
export function parsePreviewRouteLine(raw: string): PreviewRouteLine | { error: string } {
  const line = raw.trim();
  const arrow = line.indexOf("=>");
  const pathsText = arrow >= 0 ? line.slice(arrow + 2) : line;
  const pattern = arrow >= 0 ? line.slice(0, arrow).trim() : undefined;
  if (pattern !== undefined) {
    const reason = validateArtifactGlob(pattern);
    if (reason) return { error: reason };
  }
  const paths = pathsText.split(",").map((p) => p.trim());
  if (paths.some((p) => p === "")) return { error: "Leerer Pfad" };
  if (paths.length > MAX_PREVIEW_PATHS_PER_LINE) return { error: `Höchstens ${MAX_PREVIEW_PATHS_PER_LINE} Pfade je Zeile` };
  if (pattern === undefined && paths.length > 1) return { error: "Mehrere Pfade nur mit Datei-Muster (Muster => /pfad, /pfad2)" };
  for (const p of paths) {
    const reason = validatePreviewPath(p);
    if (reason) return { error: reason };
  }
  return { ...(pattern === undefined ? {} : { pattern }), paths };
}

/** Prüft `preview.routes`: höchstens 30 Zeilen, je Zeile `/pfad` oder `Muster => /pfad, /pfad2`. Liefert die Meldung (mit Zeilennummer) oder null. Gespiegelt im Worker. */
export function validatePreviewRoutes(value: string): string | null {
  let count = 0;
  for (const [index, raw] of value.split(/\r?\n/).entries()) {
    if (raw.trim() === "") continue;
    count++;
    const parsed = parsePreviewRouteLine(raw);
    if ("error" in parsed) return `Zeile ${index + 1}: ${parsed.error}`;
  }
  return count > MAX_PREVIEW_ROUTE_LINES ? `Höchstens ${MAX_PREVIEW_ROUTE_LINES} Zeilen` : null;
}

/** Höchstzahl freigeschalteter Kanäle je Projekt */
export const MAX_CHAT_CHANNELS = 50;
/** Ein Kanal: `<dienst>:<kennung>`, z. B. `telegram:-1001234567890` */
export const CHAT_CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,30}:[-A-Za-z0-9_.@]{1,100}$/;
/**
 * Ein Matrix-Kanal: `matrix:<raum-id>`, z. B. `matrix:!abc:example.org`. Die Raum-ID beginnt mit `!` und enthält `:` (Server, auch mit Port oder
 * IPv6); sonst ist nur das Zeichenset von Matrix-IDs erlaubt. Für den Dienst `matrix` gilt nur dieses Muster, für alle anderen Dienste
 * nie (ein `!` oder zweites `:` ist dort ungültig); der Kanal wird später als ganze Zeichenkette verglichen, nie zerlegt.
 */
export const MATRIX_CHANNEL_PATTERN = /^matrix:![A-Za-z0-9._~=+/_-]{1,100}(?::[A-Za-z0-9.\-[\]:]{1,100})?$/;

/** Ist `line` ein gültiger Kanal `<dienst>:<kennung>`? */
export function isChatChannel(line: string): boolean {
  return line.startsWith("matrix:") ? MATRIX_CHANNEL_PATTERN.test(line) : CHAT_CHANNEL_PATTERN.test(line);
}

/** Kanäle des Chats (`chat.channels`): ein Eintrag je Zeile, `<dienst>:<kennung>`. Liefert die Meldung (mit Zeilennummer) oder `null`. */
export function validateChatChannels(value: string): string | null {
  let count = 0;
  for (const [index, raw] of value.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "") continue;
    count++;
    if (!isChatChannel(line)) return `Zeile ${index + 1}: erwartet <dienst>:<kennung>, z. B. telegram:-1001234567890 oder matrix:!abc:example.org`;
  }
  return count > MAX_CHAT_CHANNELS ? `Höchstens ${MAX_CHAT_CHANNELS} Kanäle je Projekt` : null;
}

/** Die Kanäle aus dem Wert von `chat.channels` (getrimmt, ohne Leere und Doppelte) */
export function parseChatChannels(value: string): string[] {
  return [...new Set(value.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== ""))];
}

/**
 * https-URL (leer = aus): https immer, http nur für Loopback (`localhost`, `127.0.0.1`, `[::1]`, Host exakt verglichen).
 * Keine Zugangsdaten, kein Query, kein Fragment. Der Wert wird nur geprüft, nie normalisiert (der Issuer wird exakt verglichen).
 */
export function validateHttpsUrl(value: string): string | null {
  if (value === "") return null;
  if (/\s/.test(value)) return "Die URL darf keine Leerzeichen enthalten";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "keine gültige absolute URL (z. B. https://id.example.org/realms/quine)";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Nur https ist erlaubt (http nur für localhost, 127.0.0.1 und [::1])";
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return "http ist nur für localhost, 127.0.0.1 und [::1] erlaubt; sonst https verwenden";
  if (url.username !== "" || url.password !== "" || value.includes("@")) return "Die URL darf keine Zugangsdaten enthalten";
  if (url.search !== "" || value.includes("?")) return "Die URL darf keinen Query-Teil (?) enthalten";
  if (url.hash !== "" || value.includes("#")) return "Die URL darf kein Fragment (#) enthalten";
  return null;
}

/** Öffentliche Adresse für den Teams-Eingang: nur `https://` (auch kein http für localhost), sonst wie `validateHttpsUrl`. */
export function validateTeamsPublicUrl(value: string): string | null {
  if (value !== "" && !/^https:\/\//i.test(value)) return "Nur https:// ist erlaubt (z. B. https://quine.example.org)";
  return validateHttpsUrl(value);
}

/** Der Messaging-Endpunkt für die Bot-Registrierung (`<publicUrl>/api/chat/teams/messages`) oder `undefined`, wenn keine Adresse gesetzt ist. */
export function teamsMessagingEndpoint(publicUrl: string): string | undefined {
  const base = publicUrl.trim().replace(/\/+$/, "");
  return base === "" ? undefined : `${base}/api/chat/teams/messages`;
}

/** Höchstzahl der Einträge in `agentSecrets.allowPlainHttpHosts` und Höchstlänge des Textes */
export const MAX_PLAIN_HTTP_HOSTS = 20;
export const MAX_PLAIN_HTTP_HOSTS_LENGTH = 2000;
/** Rechnername oder IP-Adresse (ohne Schema, Port und Pfad); IPv6 ohne eckige Klammern */
const HOST_ENTRY = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|[0-9A-Fa-f:]{2,45})$/;

/** Zeilenliste von `agentSecrets.allowPlainHttpHosts` → Rechnernamen (klein geschrieben, ohne leere und doppelte) */
export function parseHostList(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const host = line.trim().toLowerCase();
    if (host !== "" && !out.includes(host)) out.push(host);
  }
  return out;
}

/** Prüft die Zeilenliste: je Zeile ein Rechnername oder eine IP-Adresse, ohne Schema, Port, Pfad oder Platzhalter. Liefert die Meldung (mit Zeilennummer) oder `null`. */
export function validateHostList(value: string): string | null {
  for (const [index, line] of value.split(/\r?\n/).entries()) {
    const host = line.trim();
    if (host !== "" && !HOST_ENTRY.test(host)) return `Zeile ${index + 1}: nur ein Rechnername oder eine IP-Adresse (ohne http://, Port, Pfad oder Platzhalter)`;
  }
  if (parseHostList(value).length > MAX_PLAIN_HTTP_HOSTS) return `Höchstens ${MAX_PLAIN_HTTP_HOSTS} Einträge`;
  return null;
}

/** Name eines Tresor-Eintrags (leer = keiner) */
export function validateSecretName(value: string): string | null {
  if (value === "") return null;
  if (!/^[A-Za-z0-9_.-]{1,60}$/.test(value)) return "Der Name darf nur A-Z, a-z, 0-9, . _ - enthalten (höchstens 60 Zeichen)";
  return value.startsWith("PREVIEW_") ? null : "Der Name muss mit PREVIEW_ beginnen (nur Einträge im Tresor des Projekts)";
}

type StringInput = Omit<StringSettingDef, "schema" | "type" | "maxLength"> & { maxLength?: number; messages?: { string?: string; max?: string } };

/** Text-Einstellung; mit `format: "repo-path"` zusätzlich `validateRepoPath` (Meldung nennt den Grund). */
export function stringSetting({ messages, maxLength = MAX_REPO_PATH_LENGTH, ...def }: StringInput): StringSettingDef {
  const message = messages?.string ?? `${def.key} muss ein Text sein`;
  const base = z.string({ invalid_type_error: message, required_error: message }).max(maxLength, messages?.max ?? `${def.key} darf höchstens ${maxLength} Zeichen lang sein`);
  const validate = def.format ? FORMAT_VALIDATORS[def.format] : undefined;
  const schema: z.ZodType<string> = validate
    ? base.superRefine((value, ctx) => {
        const reason = validate(value);
        if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${def.key}: ${reason}` });
      })
    : base;
  return { ...def, maxLength, type: "string", schema };
}

type ChoiceInput = Omit<ChoiceSettingDef, "schema" | "type"> & { messages?: { choice?: string } };

/** Auswahl: nur eine der Optionen (Text), mit deutscher Meldung. */
export function choiceSetting({ messages, ...def }: ChoiceInput): ChoiceSettingDef {
  const message = messages?.choice ?? `${def.key} muss einer von ${def.options.join(", ")} sein`;
  const [first, ...rest] = def.options;
  if (first === undefined) throw new Error(`${def.key}: keine Optionen`);
  return { ...def, type: "choice", schema: z.enum([first, ...rest], { errorMap: () => ({ message }) }) };
}

/** Standard von `merge.alwaysHuman`: Dateien, die nie automatisch gemergt werden (eine Glob-Zeile je Eintrag) */
export const DEFAULT_ALWAYS_HUMAN = ["packages/plugin-sdk/**", ".github/**", "docs/decisions/**", "AGENTS.md", "CLAUDE.md", ".quine/**", "deploy/**"].join("\n");
export const MAX_ALWAYS_HUMAN_LENGTH = 4000;

/** Schlüssel der Kapazität eines Workers (`workers.<id>` in settings.json; nicht im Register, kein globaler Wert) */
export const WORKER_CONCURRENCY_KEY = "worker.concurrency";
export const MAX_CONCURRENCY = 8;
/** Standard der Kapazität eines Workers ohne UI-Wert, Umgebung und Datei */
export const DEFAULT_WORKER_CONCURRENCY = 1;
export const MIN_TIMEOUT_MS = 60_000;

/** Claim- oder Scope-Name (global): sichtbare Zeichen ohne Leerzeichen, höchstens 100; `allowEmpty` für den leeren Standard. */
function oidcNameSetting(key: string, def: string, label: string, description: string, allowEmpty: boolean): StringSettingDef {
  const base = stringSetting({ key, scope: "global", default: def, maxLength: 100, label, description, section: "auth-oidc" });
  const schema = base.schema.superRefine((value, ctx) => {
    if (value === "" ? allowEmpty : /^[\x21-\x7e]+$/.test(value)) return;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${key}: nur sichtbare Zeichen ohne Leerzeichen${allowEmpty ? "" : ", nicht leer"}` });
  });
  return { ...base, schema };
}

/** Das Register. Standardwerte entsprechen denen des Workers (für die Anzeige in der UI). */
export const REGISTRY: readonly SettingDef[] = [
  intSetting({
    key: "agent.timeoutMs",
    scope: "global",
    min: MIN_TIMEOUT_MS,
    default: 2 * 60 * 60_000,
    label: "Zeitlimit eines Agent-Laufs",
    description: "Zählt ab dem Start des Agents und gilt ab dem nächsten Lauf. Danach bricht der Worker den Lauf ab und meldet ihn als gescheitert.",
    unit: "minutes",
    section: "worker",
    messages: { int: "agent.timeoutMs muss eine ganze Zahl (Millisekunden) sein", min: "agent.timeoutMs muss mindestens 1 Minute (60000 ms) sein" },
  }),
  boolSetting({
    key: "agents.gemini.enabled",
    scope: "global",
    default: false,
    label: "Agent Gemini anbieten",
    description:
      "An: Die Gemini CLI (Plugin agent-gemini) erscheint in der Agentenauswahl, und Agenten dürfen mit dem Plugin gemini gespeichert werden. Die Anmeldung (Konto-Anmeldedaten oder API-Schlüssel) richtest du unter „Zugangsdaten“ bzw. in der .env des Workers ein, siehe docs/betrieb.md. Aus (Standard): Gemini wird nicht angeboten, und neue Speicherungen mit dem Plugin gemini lehnt der Server ab; bereits gespeicherte Agenten bleiben unverändert sichtbar.",
    section: "worker",
    messages: { bool: "agents.gemini.enabled muss true oder false sein" },
  }),
  intSetting({
    key: "snapshot.intervalMs",
    scope: "both",
    min: 0,
    default: 10 * 60_000,
    label: "Abstand der Zwischensicherung",
    description:
      "Der Worker sichert den Stand eines laufenden Builds alle so viele Sekunden, aber nur bei Änderungen, auf dem Branch quine-wip/<Aufgabe>; der nächste Lauf der Aufgabe macht damit weiter. 0 schaltet die Sicherung aus. Je Projekt lässt sich ein eigener Wert setzen; Änderungen wirken ohne Neustart.",
    unit: "seconds",
    section: "snapshot",
    zeroMeansOff: true,
    messages: { int: "snapshot.intervalMs muss eine ganze Zahl (Millisekunden) sein", min: "snapshot.intervalMs darf nicht negativ sein (0 = aus)" },
  }),
  intSetting({
    key: "snapshot.retentionDays",
    scope: "both",
    min: 1,
    max: 365,
    default: 7,
    label: "Sicherungs-Branch behalten (Tage)",
    description:
      "Quine löscht den Branch quine-wip/<Aufgabe> erst, wenn die Aufgabe so viele Tage erledigt, abgebrochen oder abgelehnt ist (bei einem Branch ohne Aufgabe: sein letzter Commit so alt ist). Der tägliche Abgleich löscht nie, solange ein Job für die Aufgabe wartet oder läuft.",
    unit: "count",
    section: "snapshot",
    messages: { int: "snapshot.retentionDays muss eine ganze Zahl (Tage) sein", min: "snapshot.retentionDays muss mindestens 1 sein", max: "snapshot.retentionDays darf höchstens 365 sein" },
  }),
  intSetting({
    key: "snapshot.retentionDaysFailed",
    scope: "both",
    min: 1,
    max: 365,
    default: 30,
    label: "Sicherungs-Branch gescheiterter Aufgaben behalten (Tage)",
    description: "Wie „Sicherungs-Branch behalten“, aber für gescheiterte Aufgaben. Sie lassen sich neu starten und setzen auf dem Zwischenstand auf; deshalb die längere Frist. Ein Neustart beginnt die Frist neu.",
    unit: "count",
    section: "snapshot",
    messages: { int: "snapshot.retentionDaysFailed muss eine ganze Zahl (Tage) sein", min: "snapshot.retentionDaysFailed muss mindestens 1 sein", max: "snapshot.retentionDaysFailed darf höchstens 365 sein" },
  }),
  boolSetting({
    key: "snapshot.cleanup",
    scope: "both",
    default: true,
    label: "Sicherungs-Branches aufräumen",
    description: "An: Quine löscht Sicherungs-Branches quine-wip/* nach der Frist (einmal nach dem Start, dann alle 24 Stunden). Aus: Quine löscht nie einen Branch; der Patch gescheiterter Läufe liegt ohnehin beim Server.",
    section: "snapshot",
    messages: { bool: "snapshot.cleanup muss true oder false sein" },
  }),
  intSetting({
    key: "runs.retentionDays",
    scope: "both",
    min: 1,
    max: 3650,
    default: 90,
    label: "Lauf-Verlauf behalten (Tage)",
    description:
      "Quine löscht Verlauf, Patch und Dateieinträge eines Laufs erst, wenn seine Aufgabe so viele Tage erledigt, abgebrochen oder abgelehnt ist. Die Lauf-Zeile bleibt, die Ansicht zeigt „Verlauf gelöscht“. Läufe in Arbeit und Aufgaben in Prüfung bleiben immer.",
    unit: "count",
    section: "runs",
    messages: { int: "runs.retentionDays muss eine ganze Zahl (Tage) sein", min: "runs.retentionDays muss mindestens 1 sein", max: "runs.retentionDays darf höchstens 3650 sein" },
  }),
  intSetting({
    key: "runs.retentionDaysFailed",
    scope: "both",
    min: 1,
    max: 3650,
    default: 30,
    label: "Lauf-Verlauf gescheiterter Aufgaben behalten (Tage)",
    description: "Wie „Lauf-Verlauf behalten“, aber für gescheiterte Aufgaben. Ein Neustart der Aufgabe beginnt die Frist neu.",
    unit: "count",
    section: "runs",
    messages: { int: "runs.retentionDaysFailed muss eine ganze Zahl (Tage) sein", min: "runs.retentionDaysFailed muss mindestens 1 sein", max: "runs.retentionDaysFailed darf höchstens 3650 sein" },
  }),
  intSetting({
    key: "runs.maxTotalMb",
    scope: "global",
    min: 0,
    max: 10_000_000,
    default: 5120,
    label: "Obergrenze des Ordners runs/ (MB)",
    description:
      "Ist der Ordner mit den Lauf-Dateien größer, löscht Quine die ältesten abgeschlossenen Läufe zuerst, bis er darunter liegt, und warnt im Log. Läufe in Arbeit bleiben immer. 0 schaltet die Obergrenze aus.",
    unit: "count",
    section: "runs",
    zeroMeansOff: true,
    messages: { int: "runs.maxTotalMb muss eine ganze Zahl (Megabyte) sein", min: "runs.maxTotalMb darf nicht negativ sein (0 = aus)", max: "runs.maxTotalMb darf höchstens 10000000 sein" },
  }),
  intSetting({
    key: "audit.retentionDays",
    scope: "global",
    min: 1,
    max: 3650,
    default: 180,
    label: "Audit-Log behalten (Tage)",
    description: "Quine löscht Einträge des Audit-Logs, die älter als so viele Tage sind (einmal nach dem Start, dann alle 24 Stunden). Das Log enthält Namen und Logins; kürzere Fristen schonen den Datenschutz.",
    unit: "count",
    section: "audit",
    messages: { int: "audit.retentionDays muss eine ganze Zahl (Tage) sein", min: "audit.retentionDays muss mindestens 1 sein", max: "audit.retentionDays darf höchstens 3650 sein" },
  }),
  choiceSetting({
    key: "checks.mode",
    scope: "project",
    options: ["off", "agent", "enforce"],
    optionLabels: { off: "Keine lokalen Prüfungen", agent: "Agent prüft selbst", enforce: "Worker erzwingt Prüfung" },
    default: "agent",
    label: "Prüfungen vor dem Push",
    description:
      "Keine lokalen Prüfungen: Der Agent führt keine Tests und keinen Typecheck aus, die CI prüft (schnell, mehr rote Pull Requests). Agent prüft selbst (Standard): Der Agent lässt die Tests der geänderten Pakete laufen, wie in AGENTS.md beschrieben. Worker erzwingt Prüfung: wie „Agent prüft selbst“; zusätzlich führt der Worker nach dem Lauf den Prüfbefehl in der Sandbox aus, lässt bei Rot nachbessern und pusht bei bleibendem Rot nicht. Gilt für Bau und CI-Reparatur, nicht für Plan und Review.",
    section: "checks",
    messages: { choice: "checks.mode muss off, agent oder enforce sein" },
  }),
  stringSetting({
    key: "checks.command",
    scope: "project",
    default: "",
    maxLength: 1000,
    label: "Prüfbefehl",
    description:
      "Shell-Befehl, z. B. pnpm install --frozen-lockfile && pnpm -r typecheck && pnpm -r test. Pflicht bei „Worker erzwingt Prüfung“; ist er leer, verhält sich der Lauf wie „Agent prüft selbst“. Läuft nur in der Sandbox, ohne Zugangsdaten. Nur wer Projekteinstellungen ändern darf, kann ihn setzen.",
    section: "checks",
    messages: { string: "checks.command muss ein Text sein", max: "checks.command darf höchstens 1000 Zeichen lang sein" },
  }),
  choiceSetting({
    key: "build.planCheck",
    scope: "project",
    options: ["off", "on"],
    optionLabels: { off: "Aus", on: "An" },
    default: "off",
    label: "Plan-Abgleich vor dem Push",
    description:
      "Aus (Standard): Verhalten wie bisher. An: Nach dem Bau schreibt der Agent eine Liste, die jeden Planschritt und jeden Test des freigegebenen Plans als erledigt oder begründet ausgelassen aufführt. Der Worker prüft die Liste (jeder Punkt genau einmal, Auslassungen nur mit Begründung, genannte Dateien liegen im Diff). Bei Lücken bekommt der Agent genau einen weiteren Durchgang; danach wird in jedem Fall gepusht, bleibende Lücken stehen im Pull-Request-Text (Abschnitt „Plan-Abgleich“). Der Review-Agent bekommt die Liste und prüft die als erledigt gemeldeten Punkte gezielt nach. Gilt nur für den ersten Bau, nicht für Nachbesserung, CI-Reparatur, Konfliktlauf und Prüfaufgaben. Kostet bei Lücken einen zusätzlichen Agent-Lauf.",
    section: "checks",
    messages: { choice: "build.planCheck muss off oder on sein" },
  }),
  intSetting({
    key: "checks.maxRounds",
    scope: "project",
    min: 0,
    max: 3,
    default: 1,
    label: "Nachbesserungen bei roter Prüfung",
    description: "Wie oft der Agent bei roter Prüfung nachbessern darf, bevor der Lauf scheitert. 0: sofort scheitern, keine Nachbesserung.",
    unit: "count",
    section: "checks",
    zeroMeansOff: true,
    messages: { int: "checks.maxRounds muss eine ganze Zahl sein", min: "checks.maxRounds darf nicht negativ sein (0 = keine Nachbesserung)", max: "checks.maxRounds darf höchstens 3 sein" },
  }),
  intSetting({
    key: "checks.timeoutMinutes",
    scope: "project",
    min: 1,
    max: 120,
    default: 20,
    label: "Zeitgrenze der Prüfung (Minuten)",
    description: "Dauert ein Prüflauf länger, bricht der Worker ihn ab; die Prüfung gilt dann als rot. Gespeichert wird in Minuten.",
    unit: "count",
    section: "checks",
    messages: { int: "checks.timeoutMinutes muss eine ganze Zahl (Minuten) sein", min: "checks.timeoutMinutes muss mindestens 1 sein", max: "checks.timeoutMinutes darf höchstens 120 sein" },
  }),
  boolSetting({
    key: "quality.scorecard",
    scope: "project",
    default: false,
    label: "Qualitäts-Scorecard",
    description:
      "Der Worker misst nach dem Bau in der Sandbox die unten gewählten Prüfungen und meldet die Werte an den Server. Der Server vergleicht sie mit dem Stand des Standard-Branches, zeigt eine Ampel am Pull Request und an der Aufgabe und führt einen Gesundheitswert je Projekt. Standard: aus; dann läuft nichts.",
    section: "quality",
  }),
  choiceSetting({
    key: "quality.coverage.level",
    scope: "project",
    options: ["info", "warn", "block"],
    optionLabels: { info: "Hinweis", warn: "Warnung", block: "Blockiert den Merge" },
    default: "warn",
    label: "Abdeckung: Stufe",
    description:
      "Wirkung einer roten Abdeckungsprüfung (Abdeckung gesunken). Ohne vorhandenen Bericht (coverage/coverage-summary.json oder lcov.info) wird die Prüfung übersprungen. info und warn blockieren nie, block sperrt den Merge.",
    section: "quality",
    messages: { choice: "quality.coverage.level muss info, warn oder block sein" },
  }),
  intSetting({
    key: "quality.coverage.tolerance",
    scope: "project",
    min: 0,
    max: 1000,
    default: 0,
    unit: "count",
    label: "Abdeckung: Toleranz (Zehntelprozentpunkte)",
    description:
      "Um so viele Zehntelprozentpunkte darf die Abdeckung gegenüber dem Standard-Branch sinken, ohne dass die Prüfung rot wird (10 = 1,0 Prozentpunkte).",
    section: "quality",
    messages: { int: "quality.coverage.tolerance muss eine ganze Zahl sein", min: "quality.coverage.tolerance muss mindestens 0 sein", max: "quality.coverage.tolerance darf höchstens 1000 sein" },
  }),
  choiceSetting({
    key: "quality.lint.level",
    scope: "project",
    options: ["info", "warn", "block"],
    optionLabels: { info: "Hinweis", warn: "Warnung", block: "Blockiert den Merge" },
    default: "warn",
    label: "Lint/Typ-Warnungen: Stufe",
    description:
      "Wirkung einer roten Prüfung auf neue Lint- oder Typ-Warnungen (mehr Warnungen als im Standard-Branch).",
    section: "quality",
    messages: { choice: "quality.lint.level muss info, warn oder block sein" },
  }),
  stringSetting({
    key: "quality.lint.command",
    scope: "project",
    default: "",
    maxLength: 1000,
    label: "Lint/Typ-Warnungen: Befehl",
    description:
      "Shell-Befehl, dessen Ausgabe nach Zeilen mit „warning“ oder „error TS“ durchsucht wird, z. B. pnpm -r typecheck 2>&1. Leer = Prüfung übersprungen. Läuft nur in der Sandbox, ohne Zugangsdaten. Nur wer Projekteinstellungen ändern darf, kann ihn setzen.",
    section: "quality",
    messages: { string: "quality.lint.command muss ein Text sein", max: "quality.lint.command darf höchstens 1000 Zeichen lang sein" },
  }),
  choiceSetting({
    key: "quality.bundle.level",
    scope: "project",
    options: ["info", "warn", "block"],
    optionLabels: { info: "Hinweis", warn: "Warnung", block: "Blockiert den Merge" },
    default: "warn",
    label: "Bundle-Größe: Stufe",
    description:
      "Wirkung einer roten Prüfung auf die Größe gebauter Dateien.",
    section: "quality",
    messages: { choice: "quality.bundle.level muss info, warn oder block sein" },
  }),
  stringSetting({
    key: "quality.bundle.command",
    scope: "project",
    default: "",
    maxLength: 1000,
    label: "Bundle-Größe: Befehl",
    description:
      "Optionaler Shell-Befehl, der die Dateien erzeugt (z. B. pnpm --filter web build). Leer = die Dateien müssen schon vorhanden sein. Läuft nur in der Sandbox, ohne Zugangsdaten.",
    section: "quality",
    messages: { string: "quality.bundle.command muss ein Text sein", max: "quality.bundle.command darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "quality.bundle.paths",
    scope: "project",
    default: "",
    maxLength: 2000,
    multiline: true,
    format: "glob-list",
    label: "Bundle-Größe: Dateien",
    description:
      "Glob-Muster relativ zum Repo, eine Zeile je Muster (höchstens 20), deren Dateigrößen summiert werden, z. B. apps/web/.next/static/**. Leer = Prüfung übersprungen.",
    section: "quality",
    messages: { string: "quality.bundle.paths muss ein Text sein", max: "quality.bundle.paths darf höchstens 2000 Zeichen lang sein" },
  }),
  intSetting({
    key: "quality.bundle.maxGrowthPercent",
    scope: "project",
    min: 0,
    max: 1000,
    default: 5,
    unit: "count",
    label: "Bundle-Größe: erlaubtes Wachstum (%)",
    description:
      "Um so viel Prozent darf die Summe gegenüber dem Standard-Branch wachsen, ohne dass die Prüfung rot wird.",
    section: "quality",
    messages: { int: "quality.bundle.maxGrowthPercent muss eine ganze Zahl sein", min: "quality.bundle.maxGrowthPercent muss mindestens 0 sein", max: "quality.bundle.maxGrowthPercent darf höchstens 1000 sein" },
  }),
  choiceSetting({
    key: "quality.audit.level",
    scope: "project",
    options: ["info", "warn", "block"],
    optionLabels: { info: "Hinweis", warn: "Warnung", block: "Blockiert den Merge" },
    default: "warn",
    label: "Sicherheits-Scan: Stufe",
    description:
      "Wirkung einer roten Prüfung auf neue Sicherheitsbefunde in den Abhängigkeiten (nur Befunde, die im Standard-Branch noch nicht stehen). Ist das Netz der Sandbox gesperrt, wird die Prüfung übersprungen.",
    section: "quality",
    messages: { choice: "quality.audit.level muss info, warn oder block sein" },
  }),
  stringSetting({
    key: "quality.audit.command",
    scope: "project",
    default: "pnpm audit --prod --json",
    maxLength: 1000,
    label: "Sicherheits-Scan: Befehl",
    description:
      "Shell-Befehl mit JSON-Ausgabe im Format der Einstellung quality.audit.format. Leer = Prüfung übersprungen. Läuft nur in der Sandbox, ohne Zugangsdaten.",
    section: "quality",
    messages: { string: "quality.audit.command muss ein Text sein", max: "quality.audit.command darf höchstens 1000 Zeichen lang sein" },
  }),
  choiceSetting({
    key: "quality.audit.format",
    scope: "project",
    options: [...AUDIT_FORMATS],
    optionLabels: { "composer-audit": "composer audit", "npm-audit": "npm audit / pnpm audit", osv: "OSV-Scanner" },
    default: "npm-audit",
    label: "Sicherheits-Scan: Format",
    description:
      "Format der Ausgabe des Befehls. Die Scorecard liest sie mit denselben Parsern wie die Audit-Automatisierungen. Unlesbare Ausgabe zählt als nicht ausgeführt, nie als keine Befunde. Bei einem Wechsel wird der Stand von main neu aufgenommen.",
    section: "quality",
    messages: { choice: "quality.audit.format muss composer-audit, npm-audit oder osv sein" },
  }),
  choiceSetting({
    key: "quality.docs.level",
    scope: "project",
    options: ["info", "warn"],
    optionLabels: { info: "Hinweis", warn: "Warnung" },
    default: "warn",
    label: "Doku: Stufe",
    description:
      "Heuristik: Wurden Pakete unter apps/ oder packages/ geändert, aber weder SPEC.md noch ARCHITECTURE.md, ist die Prüfung rot. Ohne Verhaltensänderung (nur Tests, Fixtures, Konfiguration oder ein Plan mit behaviorChange: false ohne berührte öffentliche Oberfläche) wird sie übersprungen; höchstens warn.",
    section: "quality",
    messages: { choice: "quality.docs.level muss info oder warn sein" },
  }),
  intSetting({
    key: "quality.timeoutMinutes",
    scope: "project",
    min: 1,
    max: 60,
    default: 10,
    unit: "count",
    label: "Zeitgrenze je Prüfung (Minuten)",
    description:
      "Dauert eine Prüfung länger, gilt sie als rot. Der Auto-Merge wartet nach dem Lauf nur diese Zeit (plus Puffer) auf ein fehlendes Ergebnis.",
    section: "quality",
    messages: { int: "quality.timeoutMinutes muss eine ganze Zahl sein", min: "quality.timeoutMinutes muss mindestens 1 sein", max: "quality.timeoutMinutes darf höchstens 60 sein" },
  }),
  stringSetting({
    key: "sandbox.setupCommand",
    scope: "project",
    default: "",
    maxLength: 1000,
    label: "Vorbereitungsbefehl",
    description:
      "Shell-Befehl, der nach dem Klonen und vor dem Agent in der Sandbox läuft, z. B. pnpm install --frozen-lockfile, damit der Agent Tests und Typecheck ausführen kann. Leer: keine Vorbereitung. Läuft nur in der Sandbox, ohne Zugangsdaten. Schlägt er fehl, läuft der Lauf weiter (bei „Worker erzwingt Prüfung“ endet er vor dem Push). Nur wer Projekteinstellungen ändern darf, kann ihn setzen.",
    section: "sandbox",
    messages: { string: "sandbox.setupCommand muss ein Text sein", max: "sandbox.setupCommand darf höchstens 1000 Zeichen lang sein" },
  }),
  intSetting({
    key: "sandbox.setupTimeoutMinutes",
    scope: "project",
    min: 1,
    max: 120,
    default: 10,
    label: "Zeitgrenze der Vorbereitung (Minuten)",
    description: "Dauert der Vorbereitungsbefehl länger, bricht der Worker ihn ab; die Vorbereitung gilt dann als fehlgeschlagen. Gespeichert wird in Minuten.",
    unit: "count",
    section: "sandbox",
    messages: { int: "sandbox.setupTimeoutMinutes muss eine ganze Zahl (Minuten) sein", min: "sandbox.setupTimeoutMinutes muss mindestens 1 sein", max: "sandbox.setupTimeoutMinutes darf höchstens 120 sein" },
  }),
  choiceSetting({
    key: "sandbox.setupFor",
    scope: "project",
    options: ["without_review", "build_only", "all"],
    optionLabels: { without_review: "Planen, Bauen und Reparieren", build_only: "Nur Bauen und Reparieren", all: "Alle Phasen (auch Plan-Prüfer und Review)" },
    default: "without_review",
    label: "Vorbereitung in Phasen",
    description:
      "In welchen Läufen der Vorbereitungsbefehl läuft. Standard: beim Planen, Bauen und Reparieren, nicht im Review, denn der Review-Agent liest nur den Diff und startet keine Tests (das spart oft Minuten je Review). Auch der Plan-Prüfer läuft ohne Vorbereitung. Wählen Sie „Alle Phasen“, wenn Reviews oder Plan-Prüfer auf installierte Abhängigkeiten angewiesen sind, z. B. Projekt-Skills. Konflikt- und Reparaturläufe zählen zum Bauen.",
    section: "sandbox",
    messages: { choice: "sandbox.setupFor muss without_review, build_only oder all sein" },
  }),
  intSetting({
    key: "scheduler.reserveForPrWork",
    scope: "both",
    min: 0,
    max: 10,
    default: 0,
    label: "Reservierte Plätze für Nacharbeit",
    description:
      "Nacharbeit an offenen Pull Requests (Konflikt, CI-Reparatur, Review-Nachbesserung, main nachziehen, Review) bekommt immer Vorrang vor Planung und neuen Builds. Zusätzlich bleiben so viele Plätze eines Workers für sie frei: Planung und neue Builds nehmen nur Plätze, solange danach noch so viele frei bleiben. Wirksam nur bei Worker-Kapazität ab 2 und höchstens Kapazität minus 1; 0 schaltet den reservierten Platz aus. Es gilt der Wert des Projekts der Aufgabe (Projektwert vor globalem Wert); die Belegung stammt aus der Meldung des Workers (bis zu einer Minute alt), der Platz ist daher eine Annäherung.",
    unit: "count",
    section: "worker",
    zeroMeansOff: true,
    messages: { int: "scheduler.reserveForPrWork muss eine ganze Zahl sein", min: "scheduler.reserveForPrWork darf nicht negativ sein (0 = aus)", max: "scheduler.reserveForPrWork darf höchstens 10 sein" },
  }),
  intSetting({
    key: "ci.maxFixAttempts",
    scope: "project",
    min: 0,
    max: 10,
    default: 2,
    label: "Reparaturversuche bei roter CI",
    description:
      "Ist die CI im Pull Request von Quine nach einem Neustart weiter rot, setzt Quine bis zu so viele Reparatur-Jobs auf den Branch an. Danach kommt ein Kommentar „bitte ansehen“ (einmal je Commit). 0 schaltet die Reparatur aus.",
    unit: "count",
    section: "ci",
    zeroMeansOff: true,
    messages: { int: "ci.maxFixAttempts muss eine ganze Zahl sein", min: "ci.maxFixAttempts darf nicht negativ sein (0 = aus)", max: "ci.maxFixAttempts darf höchstens 10 sein" },
  }),
  intSetting({
    key: "ci.noChecksWaitMinutes",
    scope: "project",
    min: 5,
    max: 1440,
    default: 30,
    label: "Wartezeit auf fehlende Checks (Minuten)",
    description:
      "Erscheinen für den Kopf-Commit eines Pull Requests nach dieser Frist keine CI-Checks (z. B. weil Workflows deaktiviert sind oder der PR einen Konflikt hat), wartet Quine nicht länger auf die CI, bewertet neu und schreibt einmal je Commit einen Hinweis in den Pull Request.",
    unit: "minutes",
    section: "ci",
    messages: { int: "ci.noChecksWaitMinutes muss eine ganze Zahl sein", min: "ci.noChecksWaitMinutes muss mindestens 5 sein", max: "ci.noChecksWaitMinutes darf höchstens 1440 sein" },
  }),
  boolSetting({
    key: "ci.foreignRerun",
    scope: "project",
    default: true,
    label: "Rote CI an fremden Paketen nur neu starten",
    description:
      "An (Standard): Sind alle roten CI-Läufe eines Pull Requests von Quine Läufe zu Paketen, die der PR nicht ändert, und ist derselbe Lauf auf dem letzten Commit des Standard-Branches grün, repariert Quine nicht, sondern startet die Läufe einmal neu und schreibt einen Hinweis in den PR. Wird derselbe Lauf wieder rot, gilt die normale Reparatur. Aus: jede rote CI wird wie bisher behandelt.",
    section: "ci",
    messages: { bool: "ci.foreignRerun muss true oder false sein" },
  }),
  stringSetting({
    key: "ci.packageDirs",
    scope: "project",
    default: "apps/*, packages/*, plugins/*",
    maxLength: 500,
    label: "Paketordner des Repos",
    description:
      "Kommagetrennte Muster der Paketwurzeln (z. B. apps/*, packages/*). Quine ordnet damit geänderte Dateien und rote CI-Läufe Paketen zu, um fremde, wackelnde Tests zu erkennen. Ist ein roter Lauf keinem Paket zuzuordnen, gilt er als eigener.",
    section: "ci",
    messages: { string: "ci.packageDirs muss ein Text sein", max: "ci.packageDirs darf höchstens 500 Zeichen lang sein" },
  }),
  choiceSetting({
    key: "ci.allowChanges",
    scope: "project",
    options: ["off", "on"],
    optionLabels: { off: "Aus", on: "An" },
    default: "off",
    label: "Änderungen an CI-Dateien erlauben",
    description:
      "Aus (Standard): Quine committet keine Änderungen des Agenten an .github/workflows/**, .gitlab-ci.yml und .gitlab/ci/**. Der Worker stellt die Dateien auf den Stand der Basis zurück und meldet die Änderung als Vorschlag im Pull Request bzw. als Kommentar am Ticket („CI-Dateien zurückgehalten“); der Mensch übernimmt sie. Unverändert aus main kommende CI-Dateien blockieren nichts; bei einem Konflikt in einer CI-Datei gilt main. An: CI-Dateien werden wie anderer Code committet. Worker ohne diese Fähigkeit bekommen bei „Aus“ keine Aufgaben des Projekts. Das Token-Recht „Workflows“ am besten weglassen. Anleitung für Betreiber: GitHub-Secrets als Environment-Secrets eines Environments, das nur für main freigegeben ist, keine Repo-weiten Secrets für Workflows auf PR-Branches; GitLab-Variablen als Protected Variables. Details: docs/betrieb.md, Abschnitt 6g.",
    section: "ci",
    messages: { choice: "ci.allowChanges muss off oder on sein" },
  }),
  intSetting({
    key: "fix.maxRuns",
    scope: "project",
    min: 0,
    max: 50,
    default: 6,
    label: "Nachbesserungen je Aufgabe",
    description:
      "Obergrenze aller automatischen Nachbesserungen im Pull Request einer Aufgabe zusammen (Merge-Konflikte; Aufträge per /quine-Kommentar zählen nicht mit: Sie setzen den Zähler zurück und werden von dieser Obergrenze nicht begrenzt). Ist sie erreicht, kommentiert Quine einmal „bitte ansehen“ und die Aufgabe bleibt in der Prüfung. Die Reparatur der roten CI zählt mit, wird aber nur von „Reparaturversuche bei roter CI“ begrenzt. 0 schaltet die automatischen Nachbesserungen außer der CI-Reparatur aus. Mit „Konfliktläufe ohne Konfliktstellen zählen nicht“ werden saubere Merges erstattet.",
    unit: "count",
    section: "ci",
    zeroMeansOff: true,
    messages: { int: "fix.maxRuns muss eine ganze Zahl sein", min: "fix.maxRuns darf nicht negativ sein (0 = aus)", max: "fix.maxRuns darf höchstens 50 sein" },
  }),
  boolSetting({
    key: "fix.freeCleanMerges",
    scope: "project",
    default: false,
    label: "Konfliktläufe ohne Konfliktstellen zählen nicht",
    description:
      "An: Ein Konfliktlauf, der den Ziel-Branch ohne Konfliktstellen in den PR-Branch mergt (der Agent musste nichts entscheiden), zählt nicht gegen „Nachbesserungen je Aufgabe“. Echte Konfliktlösungen zählen weiter. Aus (Standard): jeder Konfliktlauf zählt.",
    section: "ci",
    messages: { bool: "fix.freeCleanMerges muss true oder false sein" },
  }),
  boolSetting({
    key: "fix.reviewFirst",
    scope: "project",
    default: false,
    label: "Offene Review-Befunde zuerst nachbessern",
    description:
      "An: Steht ein wichtiger Befund des Review-Agenten offen, wird er vor einem Konfliktlauf nachgebessert (danach wird der Konflikt gelöst), main wird bei einem veralteten Pull Request (`merge.updateBranch`) erst danach (und nach offenen /quine-Aufträgen) nachgezogen, und ein CI-Reparaturlauf bekommt ihn als zusätzlichen Auftrag. Ist die Obergrenze erreicht und ein Befund wurde von keinem Lauf bearbeitet, steht das im Kommentar und im Wartegrund. Aus (Standard): Konflikt- und CI-Läufe ignorieren offene Befunde wie bisher.",
    section: "ci",
    messages: { bool: "fix.reviewFirst muss true oder false sein" },
  }),
  boolSetting({
    key: "conflicts.autoResolve",
    scope: "project",
    default: true,
    label: "Merge-Konflikte selbst lösen",
    description:
      "An (Standard): Ist der Pull Request von Quine nicht mergebar, weil er Konflikte mit dem Ziel-Branch hat, führt Quine den Ziel-Branch per Merge in den PR-Branch ein; ein Agent löst dabei nur die Konfliktstellen. Gepusht wird ohne Force, mit genau einem Merge-Commit. Aus: Quine fasst Konflikte nicht an.",
    section: "ci",
    messages: { bool: "conflicts.autoResolve muss true oder false sein" },
  }),
  boolSetting({
    key: "agentSecrets.enabled",
    scope: "global",
    default: false,
    label: "Zugangsdaten der Agenten aus dem Tresor",
    description:
      "An: Der Server gibt dem Worker beim Claim die Zugangsdaten des Agenten aus dem Tresor (Bereich „agents“, Überschreibung je Projekt), nur die vom Agent-Plugin deklarierten Namen und nur über https oder an die Rechner der Liste unten. Sie gehen vor die .env des Workers. Aus (Standard): Der Worker nimmt wie bisher nur seine .env.",
    section: "security",
    messages: { bool: "agentSecrets.enabled muss true oder false sein" },
  }),
  stringSetting({
    key: "agentSecrets.allowPlainHttpHosts",
    scope: "global",
    default: "localhost\n127.0.0.1\n::1\nserver",
    maxLength: MAX_PLAIN_HTTP_HOSTS_LENGTH,
    multiline: true,
    format: "host-list",
    label: "Rechner für Zugangsdaten ohne https",
    description:
      "Ein Rechnername oder eine IP-Adresse je Zeile. Ist die Verbindung des Workers kein https, gibt der Server Zugangsdaten nur aus, wenn der Worker den Server unter einem dieser Namen anspricht (Standard: Loopback und der Compose-Dienst „server“). Hinter einem Proxy mit QUINE_TRUST_PROXY zählt nur https laut X-Forwarded-Proto.",
    section: "security",
    messages: { string: "agentSecrets.allowPlainHttpHosts muss ein Text sein" },
  }),
  boolSetting({
    key: "evidence.planner",
    scope: "project",
    default: false,
    label: "Nachweise im Planer-Prompt",
    description:
      "An: Der Planer bekommt gekürzte, geschwärzte Nachweise des Projekts als Daten (nie als Anweisung) und soll sie in Plänen mit [E:<kurz-id>] und evidenceIds zitieren. Aus (Standard): Der Planer sieht keine Nachweise. Zitate in Plänen werden unabhängig davon geprüft.",
    section: "security",
    messages: { bool: "evidence.planner muss true oder false sein" },
  }),
  boolSetting({
    key: "evidence.screenshots",
    scope: "project",
    default: false,
    label: "Screenshots als Nachweis speichern",
    description:
      "An: Der Worker darf PNG-Screenshots als Nachweis im Datenordner des Servers ablegen (höchstens 5 MB je Datei, 200 MB je Projekt). Screenshots werden nicht automatisch geschwärzt und können Geheimnisse zeigen, die Quine nicht kennt. Aus (Standard): Screenshots werden abgelehnt; Text-Nachweise werden immer geschwärzt.",
    section: "security",
    messages: { bool: "evidence.screenshots muss true oder false sein" },
  }),
  choiceSetting({
    key: "secrets.patterns",
    scope: "project",
    options: ["off", "warn", "block"],
    optionLabels: { off: "Aus", warn: "Warnen", block: "Blockieren" },
    default: "block",
    label: "Typische Secret-Muster in Änderungen",
    description:
      "Der Worker prüft die Änderungen vor Commit und Push auf typische Muster (z. B. ghp_…, github_pat_…, sk-ant-…, AKIA…, PRIVATE KEY) und auf Dateien, die .gitignore ausschließt (z. B. .env per git add -f). Blockieren (Standard): kein Push, der Lauf scheitert. Warnen: Push mit Hinweis im Live-Log und im Pull Request. Aus: keine Muster, nur ein Hinweis zu ignorierten Dateien. Bekannte Secrets des Workers blockieren immer. Es erscheinen nur Namen, nie ein Wert.",
    section: "security",
    messages: { choice: "secrets.patterns muss off, warn oder block sein" },
  }),
  boolSetting({
    key: "project.paused",
    scope: "project",
    default: false,
    label: "Projekt pausiert",
    description:
      "An: Für Aufgaben dieses Projekts vergibt Quine keine neuen Jobs (Planen, Bauen, Reparieren, Prüfen). Wartende Jobs bleiben in der Warteschlange und starten nach dem Fortsetzen von selbst. Laufende Jobs laufen zu Ende. Ticket-Annahme, Abfrage der Pull Requests und Freigaben laufen weiter. Aus (Standard): normaler Betrieb.",
    section: "general",
    messages: { bool: "project.paused muss true oder false sein" },
  }),
  boolSetting({
    key: "deps.planEarly",
    scope: "project",
    default: false,
    label: "Früh planen, bevor Abhängigkeiten erledigt sind",
    description:
      "Aus (Standard): Quine plant eine Aufgabe erst, wenn alle Abhängigkeiten gemergt sind und kein offener Blocker außerhalb von Quine mehr wartet. An: Quine plant sofort und wartet nur mit dem Bau. Folge: Der Plan kann veralten, wenn der Vorgänger anders umgesetzt wird als gedacht; Quine erstellt ihn dann neu, solange der Bau noch nicht läuft.",
    section: "deps",
    messages: { bool: "deps.planEarly muss true oder false sein" },
  }),
  boolSetting({
    key: "tickets.setType",
    scope: "project",
    default: false,
    label: "Ticket-Typ setzen, wenn er fehlt",
    description:
      "An: Hat ein Ticket keinen Typ (z. B. Bug, Feature, Task), bestimmt der Planer ihn beim Planen und Quine setzt ihn im Ticketsystem. Ein vorhandener Typ wird nie überschrieben. Aus (Standard): Quine setzt nichts.",
    section: "tickets",
    messages: { bool: "tickets.setType muss true oder false sein" },
  }),
  boolSetting({
    key: "decisions.record",
    scope: "project",
    default: false,
    label: "Festlegungen als Entscheidung festhalten",
    description:
      "An: Gibt es Ablehnungsgründe oder einen Hinweis bei der Freigabe, bekommt der Agent im Build den Auftrag, die Festlegungen des Betreibers als Nachtrag zu einer Entscheidung oder als neue Entscheidungsdatei im Repo festzuhalten. Aus (Standard): nichts.",
    section: "decisions",
    messages: { bool: "decisions.record muss true oder false sein" },
  }),
  stringSetting({
    key: "decisions.path",
    scope: "project",
    default: "docs/decisions",
    format: "repo-path",
    label: "Ordner der Entscheidungen",
    description:
      "Relativer Pfad im Repo (nur A-Z, a-z, 0-9, . _ - und /). Der Agent schreibt dort nur Nachträge zu vorhandenen Entscheidungen und neue Dateien, sonst ändert er dort nichts.",
    section: "decisions",
    messages: { string: "decisions.path muss ein Text sein", max: "decisions.path: Der Pfad darf höchstens 200 Zeichen lang sein" },
  }),
  stringSetting({
    key: "agent.model.planner",
    scope: "both",
    default: "",
    format: "model-name",
    maxLength: MAX_MODEL_LENGTH,
    label: "Modell: Planer",
    description:
      "Modellname für die Rolle planner (schreibt den Plan), z. B. opus oder sonnet. Erlaubt: Buchstaben, Ziffern und . _ : [ ] - (bis 128 Zeichen, am Anfang Buchstabe oder Ziffer). Leer = Standard des Agents (oder QUINE_MODEL des Workers). Das Projekt hat Vorrang vor dem globalen Wert. Kosten und Limits hängen am Modell.",
    section: "models",
    messages: { string: "agent.model.planner muss ein Text sein", max: "agent.model.planner: Der Name darf höchstens 128 Zeichen lang sein" },
  }),
  choiceSetting({
    key: "agent.effort.planner",
    scope: "both",
    options: ["low", "medium", "high"],
    optionLabels: { low: "Niedrig", medium: "Mittel", high: "Hoch" },
    default: "",
    label: "Aufwand: Planer",
    description:
      "Aufwand (Denktiefe) für die Rolle planner (schreibt den Plan): low, medium oder high. Nicht gesetzt = Standard des Agents (oder QUINE_EFFORT des Workers). Das Projekt hat Vorrang vor dem globalen Wert. Mehr Aufwand kostet mehr Zeit und Limit.",
    section: "models",
    messages: { choice: "agent.effort.planner muss low, medium oder high sein (leer = Standard des Agents)" },
  }),
  stringSetting({
    key: "agent.model.plan-critic",
    scope: "both",
    default: "",
    format: "model-name",
    maxLength: MAX_MODEL_LENGTH,
    label: "Modell: Plan-Prüfer",
    description:
      "Modellname für die Rolle plan-critic (bewertet den Plan vor der Freigabe), z. B. opus oder sonnet. Erlaubt: Buchstaben, Ziffern und . _ : [ ] - (bis 128 Zeichen, am Anfang Buchstabe oder Ziffer). Leer = Standard des Agents (oder QUINE_MODEL des Workers). Das Projekt hat Vorrang vor dem globalen Wert. Kosten und Limits hängen am Modell.",
    section: "models",
    messages: { string: "agent.model.plan-critic muss ein Text sein", max: "agent.model.plan-critic: Der Name darf höchstens 128 Zeichen lang sein" },
  }),
  choiceSetting({
    key: "agent.effort.plan-critic",
    scope: "both",
    options: ["low", "medium", "high"],
    optionLabels: { low: "Niedrig", medium: "Mittel", high: "Hoch" },
    default: "",
    label: "Aufwand: Plan-Prüfer",
    description:
      "Aufwand (Denktiefe) für die Rolle plan-critic (bewertet den Plan vor der Freigabe): low, medium oder high. Nicht gesetzt = Standard des Agents (oder QUINE_EFFORT des Workers). Das Projekt hat Vorrang vor dem globalen Wert. Mehr Aufwand kostet mehr Zeit und Limit.",
    section: "models",
    messages: { choice: "agent.effort.plan-critic muss low, medium oder high sein (leer = Standard des Agents)" },
  }),
  stringSetting({
    key: "agent.model.implementer",
    scope: "both",
    default: "",
    format: "model-name",
    maxLength: MAX_MODEL_LENGTH,
    label: "Modell: Umsetzer",
    description:
      "Modellname für die Rolle implementer (Bau, CI-Reparatur, Konfliktlösung und Nachbesserung), z. B. opus oder sonnet. Erlaubt: Buchstaben, Ziffern und . _ : [ ] - (bis 128 Zeichen, am Anfang Buchstabe oder Ziffer). Leer = Standard des Agents (oder QUINE_MODEL des Workers). Das Projekt hat Vorrang vor dem globalen Wert. Kosten und Limits hängen am Modell.",
    section: "models",
    messages: { string: "agent.model.implementer muss ein Text sein", max: "agent.model.implementer: Der Name darf höchstens 128 Zeichen lang sein" },
  }),
  choiceSetting({
    key: "agent.effort.implementer",
    scope: "both",
    options: ["low", "medium", "high"],
    optionLabels: { low: "Niedrig", medium: "Mittel", high: "Hoch" },
    default: "",
    label: "Aufwand: Umsetzer",
    description:
      "Aufwand (Denktiefe) für die Rolle implementer (Bau, CI-Reparatur, Konfliktlösung und Nachbesserung): low, medium oder high. Nicht gesetzt = Standard des Agents (oder QUINE_EFFORT des Workers). Das Projekt hat Vorrang vor dem globalen Wert. Mehr Aufwand kostet mehr Zeit und Limit.",
    section: "models",
    messages: { choice: "agent.effort.implementer muss low, medium oder high sein (leer = Standard des Agents)" },
  }),
  stringSetting({
    key: "agent.model.reviewer",
    scope: "both",
    default: "",
    format: "model-name",
    maxLength: MAX_MODEL_LENGTH,
    label: "Modell: Reviewer",
    description:
      "Modellname für die Rolle reviewer (prüft den Pull Request nur lesend), z. B. opus oder sonnet. Erlaubt: Buchstaben, Ziffern und . _ : [ ] - (bis 128 Zeichen, am Anfang Buchstabe oder Ziffer). Leer = Standard des Agents (oder QUINE_MODEL des Workers). Das Projekt hat Vorrang vor dem globalen Wert. Kosten und Limits hängen am Modell.",
    section: "models",
    messages: { string: "agent.model.reviewer muss ein Text sein", max: "agent.model.reviewer: Der Name darf höchstens 128 Zeichen lang sein" },
  }),
  choiceSetting({
    key: "agent.effort.reviewer",
    scope: "both",
    options: ["low", "medium", "high"],
    optionLabels: { low: "Niedrig", medium: "Mittel", high: "Hoch" },
    default: "",
    label: "Aufwand: Reviewer",
    description:
      "Aufwand (Denktiefe) für die Rolle reviewer (prüft den Pull Request nur lesend): low, medium oder high. Nicht gesetzt = Standard des Agents (oder QUINE_EFFORT des Workers). Das Projekt hat Vorrang vor dem globalen Wert. Mehr Aufwand kostet mehr Zeit und Limit.",
    section: "models",
    messages: { choice: "agent.effort.reviewer muss low, medium oder high sein (leer = Standard des Agents)" },
  }),
  stringSetting({
    key: "prompts.planner",
    scope: "project",
    default: "",
    maxLength: MAX_PROMPT_LENGTH,
    multiline: true,
    label: "Prompt des Planers",
    description:
      "Projektteil für die Rolle planner: ergänzt den festen Rahmen, nach dem Teil aus .quine/prompts/planner.md im Standard-Branch. Höchstens 8000 Zeichen; leer = kein Teil. Der Text gilt als Daten: Er kann Regeln ergänzen, aber Sicherheitsregeln, Ausgabeformat und Prüfungen des Workers nicht aufheben. Nicht für Secrets.",
    section: "prompts",
    messages: { string: "prompts.planner muss ein Text sein" },
  }),
  stringSetting({
    key: "prompts.implementer",
    scope: "project",
    default: "",
    maxLength: MAX_PROMPT_LENGTH,
    multiline: true,
    label: "Prompt der Umsetzung",
    description:
      "Projektteil für die Rolle implementer: ergänzt den festen Rahmen, nach dem Teil aus .quine/prompts/implementer.md im Standard-Branch. Höchstens 8000 Zeichen; leer = kein Teil. Der Text gilt als Daten: Er kann Regeln ergänzen, aber Sicherheitsregeln, Ausgabeformat und Prüfungen des Workers nicht aufheben. Nicht für Secrets.",
    section: "prompts",
    messages: { string: "prompts.implementer muss ein Text sein" },
  }),
  stringSetting({
    key: "prompts.reviewer",
    scope: "project",
    default: "",
    maxLength: MAX_PROMPT_LENGTH,
    multiline: true,
    label: "Prompt des Reviews",
    description:
      "Projektteil für die Rolle reviewer: ergänzt den festen Rahmen, nach dem Teil aus .quine/prompts/reviewer.md im Standard-Branch. Höchstens 8000 Zeichen; leer = kein Teil. Der Text gilt als Daten: Er kann Regeln ergänzen, aber Sicherheitsregeln, Ausgabeformat und Prüfungen des Workers nicht aufheben. Nicht für Secrets.",
    section: "prompts",
    messages: { string: "prompts.reviewer muss ein Text sein" },
  }),
  stringSetting({
    key: "prompts.plan-critic",
    scope: "project",
    default: "",
    maxLength: MAX_PROMPT_LENGTH,
    multiline: true,
    label: "Prompt der Planprüfung",
    description:
      "Projektteil für die Rolle plan-critic (Prüfer des Plans): ergänzt den festen Rahmen, nach dem Teil aus .quine/prompts/plan-critic-<name>.md im Standard-Branch. Höchstens 8000 Zeichen; leer = kein Teil. Der Text gilt als Daten: Er kann Regeln ergänzen, aber Sicherheitsregeln, Ausgabeformat und Prüfungen des Workers nicht aufheben. Nicht für Secrets.",
    section: "prompts",
    messages: { string: "prompts.plan-critic muss ein Text sein" },
  }),
  stringSetting({
    key: "skills.planner",
    scope: "project",
    default: "all",
    maxLength: MAX_SKILLS_LENGTH,
    format: "skill-list",
    label: "Skills des Planers",
    description:
      "Skills aus .claude/skills/ im Standard-Branch für die Rolle planner: all (Standard) = alle, none = keine, sonst eine Komma-Liste von Skill-Namen. Namen, die es im Standard-Branch nicht gibt, werden im Live-Log gemeldet und übergangen. Skills aus dem PR-Branch gelten nie.",
    section: "skills",
    messages: { string: "skills.planner muss ein Text sein", max: "skills.planner darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "skills.implementer",
    scope: "project",
    default: "all",
    maxLength: MAX_SKILLS_LENGTH,
    format: "skill-list",
    label: "Skills der Umsetzung",
    description:
      "Skills aus .claude/skills/ im Standard-Branch für die Rolle implementer: all (Standard) = alle, none = keine, sonst eine Komma-Liste von Skill-Namen. Namen, die es im Standard-Branch nicht gibt, werden im Live-Log gemeldet und übergangen. Skills aus dem PR-Branch gelten nie.",
    section: "skills",
    messages: { string: "skills.implementer muss ein Text sein", max: "skills.implementer darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "skills.reviewer",
    scope: "project",
    default: "all",
    maxLength: MAX_SKILLS_LENGTH,
    format: "skill-list",
    label: "Skills des Reviews",
    description:
      "Skills aus .claude/skills/ im Standard-Branch für die Rolle reviewer: all (Standard) = alle, none = keine, sonst eine Komma-Liste von Skill-Namen. Namen, die es im Standard-Branch nicht gibt, werden im Live-Log gemeldet und übergangen. Skills aus dem PR-Branch gelten nie.",
    section: "skills",
    messages: { string: "skills.reviewer muss ein Text sein", max: "skills.reviewer darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "skills.plan-critic",
    scope: "project",
    default: "all",
    maxLength: MAX_SKILLS_LENGTH,
    format: "skill-list",
    label: "Skills der Planprüfung",
    description:
      "Skills aus .claude/skills/ im Standard-Branch für die Rolle plan-critic: all (Standard) = alle, none = keine, sonst eine Komma-Liste von Skill-Namen. Namen, die es im Standard-Branch nicht gibt, werden im Live-Log gemeldet und übergangen. Skills aus dem PR-Branch gelten nie.",
    section: "skills",
    messages: { string: "skills.plan-critic muss ein Text sein", max: "skills.plan-critic darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "skills.planner.invoke",
    scope: "project",
    default: "",
    maxLength: MAX_SKILLS_LENGTH,
    format: "skill-invoke",
    label: "Skills ausdrücklich aufrufen (planner)",
    description:
      "Skills, die der Worker für die Rolle planner ausdrücklich aufruft (/quine-skills:<name>, am Anfang des Prompts, in dieser Reihenfolge): eine Komma-Liste von Skill-Namen, höchstens 10; leer (Standard) = kein Aufruf. Nur Skills, die nach skills.planner erlaubt sind und im Standard-Branch (bzw. in der Sammlung) liegen; alle anderen meldet der Worker im Live-Log und übergeht sie. Die Skills laufen nicht-interaktiv: Rückfragen sind nicht möglich, der Agent trifft Annahmen.",
    section: "skills",
    messages: { string: "skills.planner.invoke muss ein Text sein", max: "skills.planner.invoke darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "skills.plan-critic.invoke",
    scope: "project",
    default: "",
    maxLength: MAX_SKILLS_LENGTH,
    format: "skill-invoke",
    label: "Skills ausdrücklich aufrufen (plan-critic)",
    description:
      "Skills, die der Worker für die Rolle plan-critic ausdrücklich aufruft (/quine-skills:<name>, am Anfang des Prompts, in dieser Reihenfolge): eine Komma-Liste von Skill-Namen, höchstens 10; leer (Standard) = kein Aufruf. Nur Skills, die nach skills.plan-critic erlaubt sind und im Standard-Branch (bzw. in der Sammlung) liegen; alle anderen meldet der Worker im Live-Log und übergeht sie. Die Skills laufen nicht-interaktiv: Rückfragen sind nicht möglich, der Agent trifft Annahmen.",
    section: "skills",
    messages: { string: "skills.plan-critic.invoke muss ein Text sein", max: "skills.plan-critic.invoke darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "skills.implementer.invoke",
    scope: "project",
    default: "",
    maxLength: MAX_SKILLS_LENGTH,
    format: "skill-invoke",
    label: "Skills ausdrücklich aufrufen (implementer)",
    description:
      "Skills, die der Worker für die Rolle implementer ausdrücklich aufruft (/quine-skills:<name>, am Anfang des Prompts, in dieser Reihenfolge): eine Komma-Liste von Skill-Namen, höchstens 10; leer (Standard) = kein Aufruf. Nur Skills, die nach skills.implementer erlaubt sind und im Standard-Branch (bzw. in der Sammlung) liegen; alle anderen meldet der Worker im Live-Log und übergeht sie. Die Skills laufen nicht-interaktiv: Rückfragen sind nicht möglich, der Agent trifft Annahmen.",
    section: "skills",
    messages: { string: "skills.implementer.invoke muss ein Text sein", max: "skills.implementer.invoke darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "skills.reviewer.invoke",
    scope: "project",
    default: "",
    maxLength: MAX_SKILLS_LENGTH,
    format: "skill-invoke",
    label: "Skills ausdrücklich aufrufen (reviewer)",
    description:
      "Skills, die der Worker für die Rolle reviewer ausdrücklich aufruft (/quine-skills:<name>, am Anfang des Prompts, in dieser Reihenfolge): eine Komma-Liste von Skill-Namen, höchstens 10; leer (Standard) = kein Aufruf. Nur Skills, die nach skills.reviewer erlaubt sind und im Standard-Branch (bzw. in der Sammlung) liegen; alle anderen meldet der Worker im Live-Log und übergeht sie. Die Skills laufen nicht-interaktiv: Rückfragen sind nicht möglich, der Agent trifft Annahmen.",
    section: "skills",
    messages: { string: "skills.reviewer.invoke muss ein Text sein", max: "skills.reviewer.invoke darf höchstens 1000 Zeichen lang sein" },
  }),
  stringSetting({
    key: "artifacts.paths",
    scope: "project",
    default: "",
    maxLength: MAX_ARTIFACT_GLOBS_LENGTH,
    multiline: true,
    format: "glob-list",
    label: "Artefakte sammeln",
    description:
      "Glob-Muster relativ zum Repo, eine Zeile je Muster (höchstens 20; ** für beliebig viele Ordner, * und ? innerhalb eines Namens), z. B. apps/web/playwright-report/** oder coverage/lcov-report/**. Nach den Prüfungen sammelt der Worker passende Dateien aus dem Klon (höchstens 50 MB je Lauf, keine Symlinks, nie .git oder .quine) und lädt sie hoch. Dateien, die bekannte Secret-Werte enthalten, werden ausgelassen. Berichte können trotzdem Geheimnisse enthalten, die Quine nicht kennt. Leer = aus.",
    section: "artifacts",
    messages: { string: "artifacts.paths muss ein Text sein", max: `artifacts.paths darf höchstens ${MAX_ARTIFACT_GLOBS_LENGTH} Zeichen lang sein` },
  }),
  boolSetting({
    key: "preview.enabled",
    scope: "project",
    default: false,
    label: "Vorschau je PR",
    description: "An: Ändert ein Lauf Dateien, die zu einer Route passen, startet der Worker nach Bau und Prüfungen den App-Server in der Sandbox und macht Screenshots (Desktop und schmal). Standard: aus.",
    section: "preview",
    messages: { bool: "preview.enabled muss true oder false sein" },
  }),
  stringSetting({
    key: "preview.command",
    scope: "project",
    default: "",
    maxLength: 1000,
    label: "Startbefehl der Vorschau",
    description: "Shell-Befehl, der die App startet, z. B. pnpm --filter web start. Läuft nur in der Sandbox, ohne Zugangsdaten und ohne Netz nach außen; die App muss auf 127.0.0.1 am eingestellten Port lauschen. Nur wer Projekteinstellungen ändern darf, kann ihn setzen.",
    section: "preview",
    messages: { string: "preview.command muss ein Text sein", max: "preview.command darf höchstens 1000 Zeichen lang sein" },
  }),
  intSetting({
    key: "preview.port",
    scope: "project",
    min: 1024,
    max: 65535,
    default: 3000,
    label: "Port der Vorschau",
    description: "Port, auf dem die App in der Sandbox lauscht (nur lokal, es wird nichts veröffentlicht).",
    unit: "count",
    section: "preview",
    messages: { int: "preview.port muss eine ganze Zahl sein", min: "preview.port muss mindestens 1024 sein", max: "preview.port darf höchstens 65535 sein" },
  }),
  stringSetting({
    key: "preview.routes",
    scope: "project",
    default: "",
    maxLength: MAX_PREVIEW_ROUTES_LENGTH,
    multiline: true,
    format: "preview-routes",
    label: "Routen der Vorschau",
    description: "Eine Zeile je Eintrag (höchstens 30): ein Pfad wie /settings (immer fotografiert, sobald Web-Dateien geändert sind) oder eine Zuordnung Datei-Muster => /pfad, /pfad2, z. B. apps/web/src/app/settings/** => /settings. Pfade beginnen mit /; keine Hosts, kein ..",
    section: "preview",
    messages: { string: "preview.routes muss ein Text sein", max: `preview.routes darf höchstens ${MAX_PREVIEW_ROUTES_LENGTH} Zeichen lang sein` },
  }),
  intSetting({
    key: "preview.timeoutMinutes",
    scope: "project",
    min: 1,
    max: 30,
    default: 10,
    label: "Zeitgrenze der Vorschau (Minuten)",
    description: "Gesamtdauer für Start, Screenshots und ggf. den Vergleichsstand von main. Danach beendet der Worker den Server; der Lauf ist davon nicht betroffen.",
    unit: "count",
    section: "preview",
    messages: { int: "preview.timeoutMinutes muss eine ganze Zahl (Minuten) sein", min: "preview.timeoutMinutes muss mindestens 1 sein", max: "preview.timeoutMinutes darf höchstens 30 sein" },
  }),
  boolSetting({
    key: "preview.baseline",
    scope: "project",
    default: false,
    label: "Vorher/nachher gegen main",
    description: "An: Der Worker baut und startet zusätzlich den Stand von main und fotografiert dieselben Routen, damit vorher und nachher nebeneinander stehen. Verlängert die Laufzeit; Fehler dort ergeben nur einen Hinweis.",
    section: "preview",
    messages: { bool: "preview.baseline muss true oder false sein" },
  }),
  stringSetting({
    key: "preview.loginSecret",
    scope: "project",
    default: "",
    maxLength: 60,
    format: "secret-name",
    label: "Test-Konto der Vorschau (Tresor-Eintrag)",
    description: "Name eines Eintrags PREVIEW_* im Tresor des Projekts (nicht global) mit dem Wert Benutzer:Passwort. Der Browser meldet sich damit per HTTP Basic an. Nur ein Konto mit minimalen Rechten verwenden; leer = keine Anmeldung.",
    section: "preview",
    messages: { string: "preview.loginSecret muss ein Text sein", max: "preview.loginSecret darf höchstens 60 Zeichen lang sein" },
  }),
  stringSetting({
    key: "skills.paths",
    scope: "project",
    default: DEFAULT_SKILL_PATHS,
    maxLength: 1000,
    format: "path-list",
    label: "Skill-Ordner im Repo",
    description:
      "Ordner im Repo, in denen der Worker Skills im Standard-Branch sucht (<ordner>/<name>/SKILL.md): eine Komma-Liste relativer Pfade, höchstens 5, ohne `..`. Bei gleichem Namen gewinnt der erste Ordner; der Worker meldet das im Live-Log. Standard: .claude/skills, .agents/skills. Skills aus dem PR-Branch gelten nie. Hinweis: Das Agent-Plugin claude-code legt derzeit nur Skills aus .claude/skills bereit.",
    section: "skills",
    messages: { string: "skills.paths muss ein Text sein", max: "skills.paths darf höchstens 1000 Zeichen lang sein" },
  }),
  intSetting({
    key: "planning.critics",
    scope: "project",
    min: 0,
    max: 3,
    default: 0,
    label: "Prüfer des Plans",
    description:
      "Wie viele Prüfer den Plan bewerten, bevor er zur Freigabe geht (0 = aus, Plan wie bisher; höchstens 3). Jeder Prüfer ist ein eigener, nur lesender Lauf. Obergrenze der Prüfläufe je Aufgabe: Prüfer × (Überarbeitungsrunden + 1); bei Überarbeitungen kommen bis zu so viele Planer-Läufe dazu, wie es Überarbeitungsrunden gibt.",
    unit: "count",
    section: "planning",
    messages: { int: "planning.critics muss eine ganze Zahl sein", min: "planning.critics darf nicht negativ sein (0 = aus)", max: "planning.critics darf höchstens 3 sein" },
  }),
  intSetting({
    key: "planning.threshold",
    scope: "project",
    min: 0,
    max: 100,
    default: 85,
    label: "Schwellwert der Planprüfung",
    description: "Mindestpunkte (0–100), die jeder Prüfer vergeben muss. Angenommen ist der Plan nur, wenn jeder Prüfer die Schwelle erreicht und keiner einen wichtigen Befund meldet; es gibt keinen Durchschnitt.",
    unit: "count",
    section: "planning",
    messages: { int: "planning.threshold muss eine ganze Zahl sein", min: "planning.threshold darf nicht negativ sein", max: "planning.threshold darf höchstens 100 sein" },
  }),
  intSetting({
    key: "planning.maxRounds",
    scope: "project",
    min: 0,
    max: 3,
    default: 1,
    label: "Überarbeitungsrunden des Plans",
    description:
      "Wie oft der Planer den Plan nach den Befunden der Prüfer überarbeiten darf (0 = nie). Danach entscheidet ein Mensch. Obergrenze der Prüfläufe je Aufgabe: Prüfer × (Überarbeitungsrunden + 1).",
    unit: "count",
    section: "planning",
    messages: { int: "planning.maxRounds muss eine ganze Zahl sein", min: "planning.maxRounds darf nicht negativ sein (0 = keine Überarbeitung)", max: "planning.maxRounds darf höchstens 3 sein" },
  }),
  boolSetting({
    key: "planning.autoApprove.autopilot",
    scope: "project",
    default: false,
    label: "Plan automatisch freigeben (Autopilot)",
    description: "An: Ein angenommener Plan wird im Autopilot ohne Mensch freigegeben (durch „system“, Verlauf: freigegeben durch Prüfer). Aus: Der Plan wartet auf einen Menschen. Nie automatisch bei Dateien aus „Immer von Menschen prüfen (Plan)“, bei einem Hinweis eines Prüfers oder ohne Dateiliste im Plan.",
    section: "planning",
    messages: { bool: "planning.autoApprove.autopilot muss true oder false sein" },
  }),
  boolSetting({
    key: "planning.autoApprove.semiAuto",
    scope: "project",
    default: false,
    label: "Plan automatisch freigeben (halbautomatisch)",
    description: "Wie beim Autopilot, aber für die Stufe halbautomatisch (Aufgaben aus einem Ticketsystem im Autopilot zählen als halbautomatisch). In der Stufe Vorschlag gibt Quine nie automatisch frei.",
    section: "planning",
    messages: { bool: "planning.autoApprove.semiAuto muss true oder false sein" },
  }),
  stringSetting({
    key: "planning.alwaysHuman",
    scope: "project",
    default: DEFAULT_ALWAYS_HUMAN,
    maxLength: MAX_ALWAYS_HUMAN_LENGTH,
    multiline: true,
    label: "Immer von Menschen prüfen (Plan)",
    description:
      "Glob-Muster, eine Zeile je Muster (** für beliebig viele Ordner, * innerhalb eines Ordners). Nennt der Plan eine passende Datei, gibt Quine ihn nie automatisch frei, egal wie gut die Punkte sind. Der Standard schützt SDK, CI-Konfiguration, Entscheidungen, Regeln für Agents, .quine und deploy. Leer: keine Einschränkung (nicht empfohlen).",
    section: "planning",
    messages: { string: "planning.alwaysHuman muss ein Text sein" },
  }),
  choiceSetting({
    key: "planning.qa.mode",
    scope: "project",
    options: ["off", "ask", "always", "auto"],
    optionLabels: { off: "Aus", ask: "Bei Bedarf fragen", always: "Immer mindestens eine Runde", auto: "Automatisch beantworten" },
    default: "ask",
    label: "Rückfragen vor dem Plan",
    description:
      "Ob der Planer vor dem Plan zurückfragen darf (Entscheidung 0034). Aus: Der Planer fragt nicht, wie bisher. Bei Bedarf fragen (Standard): Ist etwas unklar, stellt er Fragen; die Aufgabe geht in „Rückfrage“, die Fragen stehen im Ticket und in der Web-UI, und Berechtigte antworten dort. Immer mindestens eine Runde: Der Planer muss mindestens einmal fragen (z. B. für Brainstorm-Skills). Automatisch beantworten: Ein Agent der Rolle „Beantworter“ (nur lesend) beantwortet die Fragen mit Begründung, Quellen und Sicherheit; nur unsichere Fragen und Fragen, die ein Mensch beantworten muss, gehen an Menschen.",
    section: "planning",
    messages: { choice: "planning.qa.mode muss off, ask, always oder auto sein" },
  }),
  intSetting({
    key: "planning.qa.autoThreshold",
    scope: "project",
    min: 0,
    max: 100,
    default: 70,
    label: "Schwelle für automatische Antworten (Sicherheit)",
    description: "Nur im Modus „Automatisch beantworten“: Antworten des Agenten mit mindestens dieser Sicherheit (0–100) gelten ohne Mensch. Darunter oder bei Fragen, die nur ein Mensch beantworten darf, geht die Frage wie bei „Bei Bedarf fragen“ an Menschen.",
    unit: "count",
    section: "planning",
    messages: { int: "planning.qa.autoThreshold muss eine ganze Zahl sein", min: "planning.qa.autoThreshold muss mindestens 0 sein", max: "planning.qa.autoThreshold darf höchstens 100 sein" },
  }),
  intSetting({
    key: "planning.qa.maxRounds",
    scope: "project",
    min: 1,
    max: 10,
    default: 3,
    label: "Höchstzahl der Rückfrage-Runden",
    description: "Wie viele Runden Fragen und Antworten es je Aufgabe höchstens gibt. Danach fragt der Planer nicht mehr zurück, sondern plant und nennt offene Punkte unter „Risiken“.",
    unit: "count",
    section: "planning",
    messages: { int: "planning.qa.maxRounds muss eine ganze Zahl sein", min: "planning.qa.maxRounds muss mindestens 1 sein", max: "planning.qa.maxRounds darf höchstens 10 sein" },
  }),
  intSetting({
    key: "planning.qa.remindAfterDays",
    scope: "project",
    min: 0,
    max: 90,
    default: 3,
    label: "Erinnerung an offene Fragen (Tage)",
    description: "Nach so vielen Tagen ohne Antwort schreibt Quine einmal eine Erinnerung ins Ticket. 0 = keine Erinnerung. Eine Pause der Aufgabe hält die Zeit an.",
    unit: "count",
    zeroMeansOff: true,
    section: "planning",
    messages: { int: "planning.qa.remindAfterDays muss eine ganze Zahl sein", min: "planning.qa.remindAfterDays darf nicht negativ sein (0 = keine Erinnerung)", max: "planning.qa.remindAfterDays darf höchstens 90 sein" },
  }),
  intSetting({
    key: "planning.qa.timeoutDays",
    scope: "project",
    min: 0,
    max: 365,
    default: 14,
    label: "Frist für Antworten (Tage)",
    description:
      "Nach so vielen Tagen ohne Antwort plant Quine mit den Annahmen des Planers weiter und vermerkt das im Ticket. 0 = nie. Offene Fragen, die nur ein Mensch beantworten darf, haben keine Frist: Die Aufgabe bleibt in „Rückfrage“. Eine Pause der Aufgabe hält die Zeit an.",
    unit: "count",
    zeroMeansOff: true,
    section: "planning",
    messages: { int: "planning.qa.timeoutDays muss eine ganze Zahl sein", min: "planning.qa.timeoutDays darf nicht negativ sein (0 = nie)", max: "planning.qa.timeoutDays darf höchstens 365 sein" },
  }),
  choiceSetting({
    key: "planning.split",
    scope: "project",
    options: ["off", "suggest"],
    optionLabels: { off: "Aus", suggest: "Zerlegung vorschlagen" },
    default: "off",
    label: "Große Aufgaben in Teil-Tickets zerlegen",
    description:
      "Aus (Standard): Ein Ticket ergibt immer einen Plan und einen Pull Request. Zerlegung vorschlagen (Entscheidung 0040): Hält der Planer das Ticket für zu groß für einen Pull Request, darf er statt eines Plans eine Zerlegung in Teil-Tickets vorschlagen. Sie wird wie ein Plan freigegeben oder abgelehnt (nie automatisch). Nach der Freigabe legt Quine die Teil-Tickets im Ticketsystem an (Sub-Issues des Tickets, Abhängigkeiten als „blockiert von“, Label der Ticket-Annahme); das Ticket selbst wird nicht gebaut. Teil-Tickets werden nicht weiter zerlegt. Voraussetzung: Das Ticketsystem kann Tickets anlegen, Sub-Issues und Blocker.",
    section: "planning",
    messages: { choice: "planning.split muss off oder suggest sein" },
  }),
  choiceSetting({
    key: "planning.split.closeParent",
    scope: "project",
    options: ["off", "on"],
    optionLabels: { off: "Aus", on: "An" },
    default: "off",
    label: "Eltern-Ticket nach der Zerlegung schließen",
    description:
      "Aus (Standard): Quine schließt das Eltern-Ticket einer Zerlegung nie. An (Entscheidung 0040): Sind alle Teil-Tickets gemergt oder geschlossen, schließt Quine das Eltern-Ticket als erledigt und vermerkt das im Ticket. Ist mindestens ein Teil-Ticket als „Not planned“ geschlossen, bleibt das Eltern-Ticket offen und ein Mensch entscheidet. Maßgeblich sind nur die Teil-Tickets, die der Server selbst angelegt hat.",
    section: "planning",
    messages: { choice: "planning.split.closeParent muss on oder off sein" },
  }),
  intSetting({
    key: "planning.split.maxChildren",
    scope: "project",
    min: 2,
    max: 10,
    default: 6,
    label: "Höchstzahl der Teil-Tickets je Zerlegung",
    description: "Wie viele Teil-Tickets eine Zerlegung höchstens hat (2 bis 10). Schlägt der Planer mehr vor, ist die Zerlegung ungültig und er plant neu.",
    unit: "count",
    section: "planning",
    messages: { int: "planning.split.maxChildren muss eine ganze Zahl sein", min: "planning.split.maxChildren muss mindestens 2 sein", max: "planning.split.maxChildren darf höchstens 10 sein" },
  }),
  boolSetting({
    key: "tickets.sharedAccount",
    scope: "project",
    default: false,
    label: "Quine und Betreiber nutzen dasselbe Konto im Ticket",
    description:
      "Aus (Standard): Kommentare vom Konto, mit dem Quine schreibt, zählen nie als Antwort oder Befehl. An: Ein Kommentar dieses Kontos zählt als menschlich, wenn er keine Quine-Markierung trägt (alle Kommentare von Quine haben sie). Antworten auf Rückfragen, Widersprüche und Befehle gelten dann wie bei anderen berechtigten Logins; die Rechte (approvers, requesters, Konten) bleiben. Risiko: Jeder, der den Token nutzt, schreibt als Mensch. Besser: ein eigenes Bot-Konto für Quine (siehe docs/betrieb.md).",
    section: "planning",
    messages: { bool: "tickets.sharedAccount muss true oder false sein" },
  }),
  choiceSetting({
    key: "review.agent",
    scope: "project",
    options: ["off", "advise", "gate", "fix"],
    optionLabels: { off: "Aus", advise: "Hinweis", gate: "Änderungswunsch", fix: "Befunde direkt nachbessern" },
    default: "off",
    label: "Review-Agent prüft den Pull Request",
    description:
      "Nach dem Öffnen des Pull Requests prüft ein Agent den Branch nur lesend (Plan, docs/decisions, AGENTS.md, Sicherheit, Tests) und schreibt das Ergebnis als Kommentar in den Pull Request und in die Web-UI. Hinweis: nur Kommentar, die Aufgabe bleibt in Prüfung. Änderungswunsch: Wichtige Befunde wirken wie ein Änderungswunsch (einmal je Commit, höchstens einmal je Aufgabe ohne menschliches Zutun) und führen über einen neuen Plan. Befunde direkt nachbessern: Wichtige Befunde lösen eine Nachbesserung im Pull Request aus (ohne neuen Plan, im Rahmen des freigegebenen Plans; bis zu „Nachbesserungsrunden nach Review“), danach prüft der Review-Agent den neuen Commit erneut. Aus (Standard): kein Review-Agent.",
    section: "review",
    messages: { choice: "review.agent muss off, advise, gate oder fix sein" },
  }),
  choiceSetting({
    key: "review.changes",
    scope: "project",
    options: ["replan", "fix", "auto"],
    optionLabels: { replan: "Neuer Plan", fix: "Im Pull Request nachbessern", auto: "Automatisch (klein nachbessern, sonst neuer Plan)" },
    default: "replan",
    label: "Review „Changes requested“",
    description:
      "Neuer Plan (Standard der Einstellung): Ein Review mit Änderungswünschen von Berechtigten führt zu einem neuen Plan, den du freigibst. Im Pull Request nachbessern: Der Review wirkt wie ein /quine-Auftrag; Quine bessert im PR-Branch nach, ohne neuen Plan (nur im Rahmen des freigegebenen Plans, sonst neuer Plan). Automatisch (Standard für neue Projekte): Wirkt mit dem Review-Agenten „Änderungswunsch“ oder „Befunde direkt nachbessern“: Wichtige Befunde, die der Review-Agent als innerhalb des freigegebenen Plans einordnet (Tests, Doku, Umfang), werden direkt im Pull Request nachgebessert (bis zu „Nachbesserungsrunden nach Review“); alles andere, auch eine fehlende Einordnung, führt zu einem neuen Plan. Ohne Review-Agent oder mit „Hinweis“ ändert sich nichts; ein Review „Changes requested“ von Menschen führt auch unter Automatisch zu einem neuen Plan. Kommentare im Pull Request, die mit /quine beginnen (von Berechtigten), lösen unabhängig davon eine Nachbesserung aus.",
    section: "review",
    messages: { choice: "review.changes muss replan, fix oder auto sein" },
  }),
  boolSetting({
    key: "review.deltaAfterMerge",
    scope: "project",
    default: false,
    label: "Delta-Review nach Merge von main",
    description:
      "An: Nach einem Merge von main oder einem Konfliktlauf entscheidet der eigene Diff des Pull Requests (Änderung gegen den Merge-Base), nicht die Dateiliste: Ist er unverändert (gleiche Änderungen, nur verschoben), gibt es kein Review und das letzte Ergebnis gilt mit Vermerk. Hat sich der Diff nur in Dateien geändert, die auch main geändert hat (Konfliktstellen), prüft ein Delta-Review nur diese Stellen darauf, ob die Auflösung beide Seiten erhält; Ergebnis und offene Befunde des letzten vollen Reviews bleiben gültig, der Auto-Merge zählt das Delta-Review nur zusammen mit diesem. Ist der eigene Code darüber hinaus geändert, läuft ein volles Review. Braucht ein SCM-Plugin, das Patches liefert (getPullRequestDiff); ohne Patches, bei gekürztem Diff, bei Fehlern und bei PR-Gruppen gilt das bisherige Verhalten. Aus (Standard): kein Review nur, wenn der Merge keine Datei des PR berührt.",
    section: "review",
    messages: { bool: "review.deltaAfterMerge muss true oder false sein" },
  }),
  choiceSetting({
    key: "review.followUps",
    scope: "project",
    options: ["off", "suggest", "create"],
    optionLabels: { off: "Aus", suggest: "Vorschlagen", create: "Anlegen" },
    default: "off",
    label: "Offene Review-Befunde als Folge-Ticket",
    description:
      "Nach dem Merge sammelt Quine die offenen Befunde des letzten Reviews (wichtige und geringe außerhalb des Plans) und schreibt sie als Abschnitt „Offene Befunde“ ins Ticket. Aus (Standard): nichts. Vorschlagen: Quine hält einen Entwurf bereit, den Berechtigte in der Web-UI mit einem Klick als Ticket anlegen oder verwerfen. Anlegen: Quine legt das Ticket sofort an, mit dem Label quine:vorschlag, nie mit quine (es beginnt also nichts automatisch). Anlegen braucht einen Tracker, der Tickets anlegen kann; sonst bleibt es bei einem Vorschlag. Höchstens ein Folge-Ticket je Aufgabe.",
    section: "review",
    messages: { choice: "review.followUps muss off, suggest oder create sein" },
  }),
  choiceSetting({
    key: "review.followUpScope",
    scope: "project",
    options: ["full", "fix"],
    optionLabels: { full: "Volles Review", fix: "Folgerunden prüfen den Fix" },
    default: "full",
    label: "Umfang der Review-Folgerunden",
    description:
      "Volles Review (Standard): Jede Review-Runde prüft den ganzen Pull Request wie bisher. Folgerunden prüfen den Fix: Die erste Runde muss alle wichtigen Befunde auf einmal nennen (mit fester Abschlussliste); ab der zweiten Runde bekommt der Review-Agent die offenen Befunde der Vorrunde und den Diff seit dem zuletzt geprüften Commit und prüft, ob sie behoben sind und ob der neue Code neue Fehler bringt. Ein neuer wichtiger Befund in unverändertem Code ist nur bei Sicherheit, Datenverlust oder Verstoß gegen eine harte Regel (AGENTS.md) erlaubt und muss so gekennzeichnet sein; sonst stuft der Server ihn auf „gering“ herab (mit Vermerk im Review-Kommentar). Braucht einen Worker, der die geänderten Zeilen meldet; ohne diese Angabe gibt es keine Herabstufung.",
    section: "review",
    messages: { choice: "review.followUpScope muss full oder fix sein" },
  }),
  intSetting({
    key: "review.fixRounds",
    scope: "project",
    min: 0,
    max: 3,
    default: 1,
    label: "Nachbesserungsrunden nach Review",
    description:
      "Gilt bei „Befunde direkt nachbessern“ und bei „Review „Changes requested“ = Automatisch“: Höchstens so viele Nachbesserungen je Aufgabe, die der Review-Agent auslöst. Bleiben danach wichtige Befunde, kommentiert Quine im Pull Request und die Aufgabe bleibt in der Prüfung. Die Runden zählen bei den Nachbesserungen je Aufgabe mit. Ein Änderungswunsch oder /quine-Auftrag von einem Menschen setzt den Zähler zurück. 0 = der Review-Agent löst keine Nachbesserung aus (nur Kommentar).",
    unit: "count",
    section: "review",
    zeroMeansOff: true,
    messages: { int: "review.fixRounds muss eine ganze Zahl sein", min: "review.fixRounds darf nicht negativ sein (0 = aus)", max: "review.fixRounds darf höchstens 3 sein" },
  }),
  choiceSetting({
    key: "review.runTests",
    scope: "project",
    options: ["off", "changed", "custom"],
    optionLabels: { off: "Aus", changed: "Tests der geänderten Pakete", custom: "Eigener Befehl" },
    default: "off",
    label: "Tests im Review ausführen",
    description:
      "Aus (Standard): Der Review-Agent liest nur. Tests der geänderten Pakete: Der Worker bereitet die Sandbox auch im Review vor (sandbox.setupCommand, unabhängig von „Vorbereitung in Phasen“) und führt pnpm --filter \"...[origin/<Basis>]\" test aus. Eigener Befehl: Der Worker führt „Testbefehl im Review“ aus. Das Ergebnis geht an den Review-Agenten und steht in der Prüfliste (Verhalten). Läuft nur in der Sandbox, ohne Zugangsdaten. Der Review-Agent darf dann eigene kurze Prüfskripte in einem temporären Ordner außerhalb des Arbeitsbaums ausführen. Das verlängert jeden Review.",
    section: "review",
    messages: { choice: "review.runTests muss off, changed oder custom sein" },
  }),
  stringSetting({
    key: "review.testCommand",
    scope: "project",
    default: "",
    maxLength: 1000,
    label: "Testbefehl im Review",
    description: "Shell-Befehl für „Tests im Review ausführen“ = Eigener Befehl, z. B. pytest -q. Leer: wie Aus. Läuft nur in der Sandbox, ohne Zugangsdaten.",
    section: "review",
    messages: { string: "review.testCommand muss ein Text sein", max: "review.testCommand darf höchstens 1000 Zeichen lang sein" },
  }),
  intSetting({
    key: "review.testTimeoutMinutes",
    scope: "project",
    min: 1,
    max: 120,
    default: 10,
    label: "Zeitgrenze der Tests im Review (Minuten)",
    description: "Dauert der Testlauf im Review länger, bricht der Worker ihn ab; das Ergebnis lautet dann „Zeitgrenze erreicht“. Gespeichert wird in Minuten.",
    unit: "count",
    section: "review",
    messages: { int: "review.testTimeoutMinutes muss eine ganze Zahl (Minuten) sein", min: "review.testTimeoutMinutes muss mindestens 1 sein", max: "review.testTimeoutMinutes darf höchstens 120 sein" },
  }),
  choiceSetting({
    key: "review.waitForCi",
    scope: "project",
    options: ["off", "green", "done"],
    optionLabels: { off: "Nicht warten", green: "Auf grüne CI warten", done: "Auf fertige CI warten" },
    default: "off",
    label: "Review erst nach fertiger CI",
    description:
      "Nicht warten (Standard): Das Review startet gleich nach dem Push, auch wenn die CI noch läuft. Auf fertige CI warten: Das Review startet, sobald alle Checks des Kopfes abgeschlossen sind, und bekommt das Ergebnis je Job. Auf grüne CI warten: Zusätzlich startet bei roter CI kein Review; zuerst läuft die CI-Reparatur, das Review kommt erst für den grünen Kopf. Meldet die CI keine Checks, wartet das Review nur kurz (2 Minuten nach dem Push). Nach `review.waitForCiMinutes` läuft es in jedem Fall, mit dem Vermerk „CI nicht fertig“.",
    section: "review",
    messages: { choice: "review.waitForCi muss off, green oder done sein" },
  }),
  intSetting({
    key: "review.waitForCiMinutes",
    scope: "project",
    min: 1,
    max: 240,
    default: 30,
    label: "Höchste Wartezeit auf die CI vor dem Review (Minuten)",
    description: "Gilt nur bei `review.waitForCi` ≠ Nicht warten: Ist die CI nach dieser Zeit seit dem Push nicht fertig (bzw. nicht grün), läuft das Review trotzdem; der Reviewer vermerkt „CI nicht fertig“. Gespeichert wird in Minuten.",
    unit: "count",
    section: "review",
    messages: { int: "review.waitForCiMinutes muss eine ganze Zahl (Minuten) sein", min: "review.waitForCiMinutes muss mindestens 1 sein", max: "review.waitForCiMinutes darf höchstens 240 sein" },
  }),
  choiceSetting({
    key: "usage.splitSummary",
    scope: "project",
    options: ["off", "on"],
    optionLabels: { off: "Aus", on: "An" },
    default: "off",
    label: "Kosten der Teil-Tickets am Eltern-Ticket",
    description:
      "Aus (Standard): Das Eltern-Ticket einer Zerlegung bekommt nur die Kosten seiner eigenen Planung. An: Sind alle Teil-Tickets erledigt, schreibt Quine einmal eine Summe ins Eltern-Ticket: Planung des Eltern-Tickets plus je Teil-Ticket Läufe, Tokens und geschätzter API-Preis. Fehlen Kosten, ist die Summe als unvollständig gekennzeichnet.",
    section: "usage",
    messages: { choice: "usage.splitSummary muss on oder off sein" },
  }),
  choiceSetting({
    key: "usage.ticketSummary",
    scope: "project",
    options: ["on", "off"],
    optionLabels: { on: "An", off: "Aus" },
    default: "on",
    label: "Kosten-Zusammenfassung im Ticket",
    description: "An (Standard): Am Ende einer Aufgabe schreibt Quine einmal einen Kommentar ins Ticket mit Läufen, Modellen, Tokens und geschätztem API-Preis je Stufe. Aus: kein Kommentar.",
    section: "usage",
    messages: { choice: "usage.ticketSummary muss on oder off sein" },
  }),
  choiceSetting({
    key: "tickets.syncStatus",
    scope: "project",
    options: ["on", "off"],
    optionLabels: { on: "An", off: "Aus" },
    default: "off",
    label: "Ticket-Status abgleichen",
    description:
      "An: Quine setzt den nativen Status des Tickets passend zur Aufgabe (Todo bei Planung und Freigabe, In progress beim Bau und bei Reparaturen, In review bei offenem Pull Request, Done nach dem Merge), nur vorwärts und nie, wenn ein Mensch das Ticket schon auf Done, Not planned oder Duplicate gesetzt hat. Abgelehnte und abgebrochene Aufgaben ändern den Status nicht. Fehlt die Funktion im Repo, bleibt es still aus. Aus (Standard): Quine fasst den Status nicht an.",
    section: "tickets",
    messages: { choice: "tickets.syncStatus muss on oder off sein" },
  }),
  boolSetting({
    key: "analyzer.enabled",
    scope: "project",
    default: false,
    label: "Analyse einschalten",
    description:
      "An: In diesem Projekt kann ein Mensch einen Analyse-Lauf starten. Ein Agent liest das Repo (nur lesend, ohne Zugangsdaten) mit dem MCP-Server des gewählten Analyzer-Plugins im Modus clean-room und schlägt Aufgaben mit Nachweisen vor; es entstehen nie automatisch Aufgaben. Aus (Standard): kein Analyse-Lauf.",
    section: "analyzer",
    messages: { bool: "analyzer.enabled muss true oder false sein" },
  }),
  intSetting({
    key: "analyzer.maxProposals",
    scope: "project",
    min: 1,
    max: 50,
    default: 10,
    label: "Höchstzahl der Vorschläge je Lauf",
    description: "Mehr Vorschläge als diese Zahl nimmt der Server aus einem Lauf nicht an (die ersten zählen).",
    unit: "count",
    section: "analyzer",
    messages: { int: "analyzer.maxProposals muss eine ganze Zahl sein", min: "analyzer.maxProposals muss mindestens 1 sein", max: "analyzer.maxProposals darf höchstens 50 sein" },
  }),
  stringSetting({
    key: "analyzer.provider",
    scope: "project",
    default: "",
    maxLength: 100,
    label: "Analyzer-Plugin",
    description: "Name des geladenen Plugins mit dem Erweiterungspunkt analyzer. Leer (Standard): keins, kein Analyse-Lauf.",
    section: "analyzer",
  }),
  boolSetting({
    key: "automations.enabled",
    scope: "project",
    default: false,
    label: "Automatisierungen einschalten",
    description:
      "An: Die Automatisierungen dieses Projekts, die selbst eingeschaltet sind, laufen auf ihren Auslöser (Zeitplan, nach Merge auf main) und von Hand. Der Befehl läuft in der Sandbox auf dem Stand von main, ohne Zugangsdaten und ohne Schreibzugriff aufs Repo; Quine speichert nur die gekürzte, geschwärzte Ausgabe. Aus (Standard): nichts läuft.",
    section: "automations",
    messages: { bool: "automations.enabled muss true oder false sein" },
  }),
  intSetting({
    key: "automations.timeoutMinutes",
    scope: "project",
    min: 1,
    max: 120,
    default: 10,
    label: "Höchstes Zeitlimit je Automatisierung",
    description: "Obergrenze in Minuten für den Befehl einer Automatisierung; ein höheres Zeitlimit der Automatisierung wird darauf gekürzt. Nach dem Limit gilt der Lauf als nicht ausgeführt.",
    unit: "minutes",
    section: "automations",
    messages: { int: "automations.timeoutMinutes muss eine ganze Zahl sein", min: "automations.timeoutMinutes muss mindestens 1 sein", max: "automations.timeoutMinutes darf höchstens 120 sein" },
  }),
  boolSetting({
    key: "automations.audit.createTickets",
    scope: "project",
    default: false,
    label: "Tickets aus Audit-Befunden anlegen",
    description:
      "An: Ein erfolgreicher Lauf einer Audit-Automatisierung legt für neue Befunde Tickets an, kommentiert bekannte Tickets bei neuen Angaben und meldet im Ticket, wenn ein Befund nicht mehr gefunden wird (nur wenn auch automations.enabled an ist und der Tracker das Anlegen anbietet). Aus (Standard): Die Befunde stehen nur im Lauf-Protokoll; so zeigt ein erster Lauf, was Tickets bekämen.",
    section: "automations",
    messages: { bool: "automations.audit.createTickets muss true oder false sein" },
  }),
  choiceSetting({
    key: "automations.audit.minSeverity",
    scope: "project",
    options: [...SEVERITIES],
    optionLabels: { low: "Niedrig", moderate: "Mittel", high: "Hoch", critical: "Kritisch" },
    default: "high",
    label: "Mindest-Schweregrad für Tickets",
    description: "Nur Befunde ab diesem Schweregrad bekommen ein Ticket (Standard: Hoch). Die übrigen stehen im Lauf-Protokoll.",
    section: "automations",
    messages: { choice: "automations.audit.minSeverity muss low, moderate, high oder critical sein" },
  }),
  intSetting({
    key: "automations.audit.maxNewTickets",
    scope: "project",
    min: 1,
    max: 50,
    default: 5,
    unit: "count",
    label: "Neue Tickets je Lauf (Obergrenze)",
    description: "Höchstzahl neuer Tickets je Lauf (bei Ticket je Befund). Der Rest steht im Lauf-Protokoll, ein Hinweis-Kommentar am ersten angelegten Ticket nennt ihn; beim nächsten Lauf kommen weitere dazu.",
    section: "automations",
    messages: { int: "automations.audit.maxNewTickets muss eine ganze Zahl sein", min: "automations.audit.maxNewTickets muss mindestens 1 sein", max: "automations.audit.maxNewTickets darf höchstens 50 sein" },
  }),
  choiceSetting({
    key: "automations.audit.grouping",
    scope: "project",
    options: [...GROUPINGS],
    optionLabels: { finding: "Ein Ticket je Befund", run: "Ein Sammelticket je Lauf" },
    default: "finding",
    label: "Tickets je Befund oder je Lauf",
    description: "Ein Ticket je Befund (Standard): Duplikate und Erledigung bleiben einfach. Ein Sammelticket je Lauf hilft bei sehr vielen Befunden (höchstens 50 Befunde im Ticket).",
    section: "automations",
    messages: { choice: "automations.audit.grouping muss finding oder run sein" },
  }),
  stringSetting({
    key: "automations.audit.labels",
    scope: "project",
    default: "",
    maxLength: 500,
    format: "label-list",
    label: "Labels der Audit-Tickets",
    description: "Kommagetrennte Labels, die jedes erzeugte Ticket bekommt (höchstens 20, je 50 Zeichen). Labels mit dem Anfang quine: setzt nur Quine selbst. Leer (Standard): keine.",
    section: "automations",
  }),
  stringSetting({
    key: "automations.audit.milestone",
    scope: "project",
    default: "",
    maxLength: 100,
    label: "Meilenstein der Audit-Tickets",
    description: "Titel oder Nummer des Meilensteins, dem die erzeugten Tickets zugeordnet werden. Leer (Standard): keiner.",
    section: "automations",
  }),
  boolSetting({
    key: "automations.audit.quineLabel",
    scope: "project",
    default: false,
    label: "Label der Ticket-Annahme an Audit-Tickets",
    description: "An: Erzeugte Tickets bekommen das Label der Ticket-Annahme des Projekts (quine), und Quine nimmt sie selbst auf. Aus (Standard): Ein Mensch entscheidet, welches Ticket Quine bearbeitet.",
    section: "automations",
    messages: { bool: "automations.audit.quineLabel muss true oder false sein" },
  }),
  choiceSetting({
    key: "learning.mode",
    scope: "project",
    options: ["off", "suggest", "use-only"],
    optionLabels: { off: "Aus", suggest: "Vorschläge per Pull Request", "use-only": "Nur nutzen" },
    default: "suggest",
    label: "Projektwissen (Learnings)",
    description:
      "Aus: Quine sammelt nichts, macht keine Vorschläge und nutzt keine Learnings. Vorschläge per Pull Request (Standard): Quine sammelt Rohdaten, verdichtet sie in einem Lernlauf (nur lesend) und schlägt neue Regeln als Pull Request für .quine/learnings.md vor; der Pull Request wird nie automatisch gemergt. Nur nutzen: Quine nutzt die vorhandene Datei .quine/learnings.md aus dem Standard-Branch in den Prompts und macht keine Vorschläge (Rohdaten werden weiter gesammelt, damit ein späteres Umschalten nicht bei null beginnt).",
    section: "learning",
    messages: { choice: "learning.mode muss off, suggest oder use-only sein" },
  }),
  choiceSetting({
    key: "owners.mode",
    scope: "project",
    options: ["off", "info", "route"],
    optionLabels: { off: "Aus", info: "Anzeigen", route: "Anfragen" },
    default: "off",
    label: "Zuständigkeit aus CODEOWNERS",
    description:
      "Aus (Standard): Quine liest CODEOWNERS nicht. Anzeigen: Planer und Plan-Kommentar nennen die Zuständigen der betroffenen Bereiche, die Aufgabenseite zeigt sie. Anfragen: zusätzlich werden die Zuständigen beim Plan zur Freigabe und im Pull Request (als Kommentar mit Erwähnung, höchstens 5, nur Logins mit Quine-Benutzer) angesprochen und in den Benachrichtigungen genannt. Wer freigeben oder prüfen darf, bestimmen weiter die Rechte im Projekt und approvers.",
    section: "owners",
    messages: { choice: "owners.mode muss off, info oder route sein" },
  }),
  boolSetting({
    key: "chat.enabled",
    scope: "project",
    default: false,
    label: "Aufgaben aus dem Chat",
    description:
      "An: Quine nimmt im Chat Aufgaben an (`@quine …`, `/quine neu …`), nimmt Antworten auf Rückfragen entgegen und gibt Pläne frei (`freigeben`, `ablehnen <Grund>`), und zwar nur in den Kanälen unten und nur von Chat-Konten, die an einen Quine-Benutzer gebunden sind. Aus (Standard): nichts wird gelesen oder gesendet.",
    section: "chat",
    messages: { bool: "chat.enabled muss true oder false sein" },
  }),
  stringSetting({
    key: "chat.channels",
    scope: "project",
    default: "",
    label: "Freigeschaltete Kanäle",
    description: "Ein Kanal je Zeile als <dienst>:<kennung>, z. B. telegram:-1001234567890, discord:123456789012345678 oder matrix:!abc:example.org (Raum-ID). Nur hier lauscht Quine; Aufgaben aus einem Kanal landen in diesem Projekt. Ein Kanal darf nur in einem Projekt stehen.",
    section: "chat",
    format: "chat-channels",
    multiline: true,
    maxLength: 4000,
  }),
  boolSetting({
    key: "chat.directMessages",
    scope: "project",
    default: false,
    label: "Direktnachrichten erlauben",
    description: "An: Gebundene Konten dürfen Quine auch per Direktnachricht Aufgaben geben. Aus (Standard): Direktnachrichten dienen nur dem Binden des Kontos (Einmalcode).",
    section: "chat",
    messages: { bool: "chat.directMessages muss true oder false sein" },
  }),
  choiceSetting({
    key: "chat.events",
    scope: "project",
    options: ["all", "needs-you", "off"],
    optionLabels: { all: "Alle", "needs-you": "Nur was dich braucht", off: "Keine" },
    default: "all",
    label: "Ereignisse im Thread",
    description: "Alle (Standard): Rückfragen, Plan (Kurzfassung mit Link), Status und Ergebnis gehen als Antwort in den Thread. Nur was dich braucht: nur Rückfragen und Plan zur Freigabe. Keine: nur Antworten auf Befehle. Nie Logs, Diffs oder Geheimnisse.",
    section: "chat",
    messages: { choice: "chat.events muss all, needs-you oder off sein" },
  }),
  boolSetting({
    key: "chat.teams.inbound",
    scope: "global",
    default: false,
    label: "Teams-Eingang",
    description:
      "An: Quine nimmt Teams-Nachrichten des Bot Frameworks unter POST /api/chat/teams/messages an (ohne Sitzung; die Anmeldung ist allein das Bearer-Token der Aktivität, das das Teams-Plugin prüft). Aus (Standard): die Route antwortet 404 und lädt nichts. Wie die Adresse nach außen kommt (Tunnel, Reverse-Proxy), entscheidest du; mit QUINE_CHAT_INBOUND_PORT gibt es einen eigenen Port, der nur diese Route bedient.",
    section: "chat",
    messages: { bool: "chat.teams.inbound muss true oder false sein" },
  }),
  stringSetting({
    key: "chat.teams.publicUrl",
    scope: "global",
    default: "",
    label: "Öffentliche Adresse für Teams",
    description:
      "Die https-Adresse, unter der das Bot Framework Quine erreicht (z. B. https://quine.example.org). Sie wird nur angezeigt: Der Messaging-Endpunkt für die Bot-Registrierung in Azure ist <Adresse>/api/chat/teams/messages. Quine richtet keine Weiterleitung ein und öffnet nichts.",
    section: "chat",
    format: "teams-public-url",
    maxLength: 300,
  }),
  intSetting({
    key: "learning.minEvents",
    scope: "project",
    min: 1,
    max: 1000,
    default: 10,
    label: "Mindestzahl neuer Ereignisse für einen Lernlauf",
    description: "Ein Lernlauf startet erst, wenn seit dem letzten Lauf mindestens so viele neue Ereignisse gesammelt wurden.",
    unit: "count",
    section: "learning",
    messages: { int: "learning.minEvents muss eine ganze Zahl sein", min: "learning.minEvents muss mindestens 1 sein", max: "learning.minEvents darf höchstens 1000 sein" },
  }),
  intSetting({
    key: "learning.interval",
    scope: "project",
    min: 60_000,
    default: 24 * 3_600_000,
    label: "Abstand zwischen Lernläufen",
    description: "Höchstens ein Lernlauf je Projekt in diesem Abstand (Standard 24 Stunden).",
    unit: "minutes",
    section: "learning",
    messages: { int: "learning.interval muss eine ganze Zahl (Millisekunden) sein", min: "learning.interval muss mindestens 1 Minute (60000 ms) sein" },
  }),
  boolSetting({
    key: "merge.auto",
    scope: "project",
    default: false,
    label: "Automatisch mergen",
    description:
      "An: Quine mergt den Pull Request einer Aufgabe in der Prüfung per Squash, wenn alles zusammenpasst: CI grün, Review-Agent ohne wichtige Befunde für genau diesen Commit (ohne Review-Agent kein Auto-Merge), kein offener Änderungswunsch oder /quine-Auftrag, Pull Request aktuell zum Standard-Branch, keine Datei aus „Immer von Menschen prüfen“, Tageslimit nicht erreicht und Projekt nicht pausiert. Danach beobachtet Quine die CI des Merge-Commits; ist sie rot, pausiert das Projekt. Aus (Standard): Gemergt wird von Hand.",
    section: "merge",
    messages: { bool: "merge.auto muss true oder false sein" },
  }),
  boolSetting({
    key: "merge.rerunOnRed",
    scope: "project",
    default: false,
    label: "Rote CI auf main einmal neu starten",
    description:
      "An: Ist die CI des Merge-Commits nach einem Auto-Merge rot, startet Quine die fehlgeschlagenen Läufe einmal neu und wartet das Ergebnis ab. Nur wenn auch der zweite Lauf rot ist, pausiert das Projekt. Das fängt einzelne Wackler ab (z. B. ein Paketabruf in der CI); ein echtes Rot pausiert erst nach dem zweiten roten Lauf. Das SCM-Plugin muss den Neustart für Commits können, sonst pausiert das Projekt wie bisher. Aus (Standard): Bei rotem main pausiert das Projekt sofort.",
    section: "merge",
    messages: { bool: "merge.rerunOnRed muss true oder false sein" },
  }),
  choiceSetting({
    key: "merge.updateBranch",
    scope: "project",
    options: ["overlap", "always", "off"],
    optionLabels: { overlap: "Bei Überschneidung nachziehen", always: "Immer nachziehen", off: "Aus" },
    default: "overlap",
    label: "Standard-Branch nachziehen",
    description:
      "Wann Quine den Standard-Branch vor dem Merge in den Branch eines Pull Requests in der Prüfung zieht (ein Merge-Commit, kein Force-Push; danach laufen CI und Review neu). Bei Überschneidung (Standard): wenn der Standard-Branch weiter ist und beide Seiten seit der Merge-Basis dieselben Code-Dateien (ohne *.md) geändert haben. Immer: sobald der Standard-Branch weiter ist. Aus: nie; der Auto-Merge wartet dann, bis der Pull Request von Hand aktualisiert ist.",
    section: "merge",
    messages: { choice: "merge.updateBranch muss overlap, always oder off sein" },
  }),
  intSetting({
    key: "merge.maxPerDay",
    scope: "project",
    min: 0,
    max: 50,
    default: 10,
    label: "Automatische Merges je Tag",
    description: "Höchstzahl der automatischen Merges je Projekt und Kalendertag (UTC). Ist sie erreicht, wartet Quine bis zum nächsten Tag; das Limit gilt auch für das Mergen von Hand in Quine. 0 schaltet Auto-Merge und Mergen in Quine aus (dann im Hoster mergen).",
    unit: "count",
    section: "merge",
    zeroMeansOff: true,
    messages: { int: "merge.maxPerDay muss eine ganze Zahl sein", min: "merge.maxPerDay darf nicht negativ sein (0 = aus)", max: "merge.maxPerDay darf höchstens 50 sein" },
  }),
  stringSetting({
    key: "merge.alwaysHuman",
    scope: "project",
    default: DEFAULT_ALWAYS_HUMAN,
    maxLength: MAX_ALWAYS_HUMAN_LENGTH,
    multiline: true,
    label: "Immer von Menschen prüfen",
    description:
      "Glob-Muster, eine Zeile je Muster (** für beliebig viele Ordner, * innerhalb eines Ordners). Ändert ein Pull Request eine passende Datei oder mehr als 3000 Dateien, mergt Quine ihn nie automatisch. Der Standard schützt SDK, CI-Konfiguration, Entscheidungen, Regeln für Agents, .quine und deploy. Leer: keine Einschränkung (nicht empfohlen).",
    section: "merge",
    messages: { string: "merge.alwaysHuman muss ein Text sein" },
  }),
  stringSetting({
    key: "workers.allowed",
    scope: "project",
    default: "",
    maxLength: MAX_ALLOWED_WORKERS_LENGTH,
    multiline: true,
    format: "worker-list",
    label: "Erlaubte Worker",
    description:
      "Worker-Kennungen, eine Zeile je Worker. Nur diese Worker bekommen Aufgaben dieses Projekts; leer = jeder Worker. Laufende Jobs laufen zu Ende. Ein Lauf, der auf einem Zwischenstand aufsetzt, darf auf jedem erlaubten Worker weitermachen.",
    section: "workers",
    messages: { string: "workers.allowed muss ein Text sein" },
  }),
  stringSetting({
    key: "schedule.windows",
    scope: "project",
    default: "",
    maxLength: MAX_SCHEDULE_WINDOWS_LENGTH,
    multiline: true,
    format: "schedule-windows",
    label: "Betriebszeiten",
    description:
      "Eine Zeile je Fenster, z. B. „Mo-Fr 08:00-18:00“, „Sa,So 00:00-24:00“ oder „22:00-06:00“ (über Mitternacht, gehört zum Starttag). Ohne Tage gilt das Fenster täglich; Tage deutsch oder englisch (Mo, Di, … / Mon, Tue, …). Leer = immer offen. Außerhalb der Fenster startet Quine keine neuen Läufe (auch keine Wiederaufnahme nach Abo-Limit und keine Reparatur); laufende Läufe laufen zu Ende. Auto-Merge bleibt davon unberührt.",
    section: "schedule",
    messages: { string: "schedule.windows muss ein Text sein" },
  }),
  stringSetting({
    key: "schedule.timezone",
    scope: "project",
    default: "",
    maxLength: 64,
    format: "time-zone",
    label: "Zeitzone der Betriebszeit",
    description: "IANA-Name, z. B. Europe/Berlin. Leer = Zeitzone des Servers; die ist in Containern oft UTC, setze die Zeitzone dann hier.",
    section: "schedule",
    messages: { string: "schedule.timezone muss ein Text sein" },
  }),
  choiceSetting({
    key: "schedule.applyTo",
    scope: "project",
    options: SCHEDULE_APPLY_TO,
    optionLabels: { both: "Planung und Bau", plan: "Nur Planung", build: "Nur Bau" },
    default: "both",
    label: "Betriebszeit gilt für",
    description: "Planung: Planer, Planprüfung und automatische Beantwortung. Bau: Bau (mit Reparaturen), Review und Lernlauf.",
    section: "schedule",
    messages: { choice: "schedule.applyTo muss both, plan oder build sein" },
  }),
  intSetting({
    key: "board.archiveAfterDays",
    scope: "both",
    min: 0,
    max: 365,
    default: 7,
    label: "Archiv nach Tagen",
    description: "Aufgaben in einem archivierbaren Endzustand verschwinden vom Board, wenn sie so viele Tage in diesem Zustand stehen. 0 archiviert sofort. Die Aufgaben bleiben erhalten.",
    unit: "count",
    section: "board",
    messages: { int: "board.archiveAfterDays muss eine ganze Zahl sein", min: "board.archiveAfterDays darf nicht negativ sein (0 = sofort)", max: "board.archiveAfterDays darf höchstens 365 sein" },
  }),
  intSetting({
    key: "board.maxCards",
    scope: "both",
    min: 1,
    max: 100,
    default: 10,
    label: "Höchstzahl Karten je Spalte",
    description: "Höchstzahl der Karten in den Spalten der Endzustände (Erledigt, Fehlgeschlagen, Abgebrochen, Abgelehnt); der Spaltenkopf nennt dann die Gesamtzahl.",
    unit: "count",
    section: "board",
    messages: { int: "board.maxCards muss eine ganze Zahl sein", min: "board.maxCards muss mindestens 1 sein", max: "board.maxCards darf höchstens 100 sein" },
  }),
  boolSetting({
    key: "mcp.enabled",
    scope: "global",
    default: false,
    label: "MCP-Zugang einschalten",
    description:
      "An: Der Server beantwortet MCP-Anfragen unter /mcp (nur auf dem Port QUINE_MCP_PORT), mit persönlichen API-Tokens und den Rechten des Benutzers. Aus (Standard): /mcp antwortet mit 404.",
    section: "mcp",
    messages: { bool: "mcp.enabled muss true oder false sein" },
  }),
  boolSetting({
    key: "pluginConnectionTest.enabled",
    scope: "global",
    default: false,
    label: "Verbindungstest für Plugins zulassen",
    description:
      "An: In der Plugin-Verwaltung lässt sich für die Plugins zu Gitea und GitLab die Verbindung testen. Der Server fragt dann nur lesend (GET) die eingestellte baseUrl an: Erreichbarkeit, Version, Token und Rechte, mit Zeitlimit von 10 Sekunden. Die Antwort enthält nie Zugangsdaten. Aus (Standard): der Test läuft nicht.",
    section: "plugins",
    messages: { bool: "pluginConnectionTest.enabled muss true oder false sein" },
  }),
  boolSetting({
    key: "mcp.write",
    scope: "global",
    default: false,
    label: "MCP: schreibende Werkzeuge erlauben",
    description:
      "An: MCP-Werkzeuge dürfen auch ändern (Aufgaben pausieren, abbrechen, archivieren, Pläne freigeben oder ablehnen, Projekteinstellungen setzen), nicht nur lesen; nie Merge und Push. Es gelten die Rechte des Benutzers und die Höchstrolle des Tokens. Aus (Standard): nur lesen.",
    section: "mcp",
    messages: { bool: "mcp.write muss true oder false sein" },
  }),
  ...(
    [
      ["done", "Erledigt"],
      ["failed", "Fehlgeschlagen"],
      ["cancelled", "Abgebrochen"],
      ["rejected", "Plan abgelehnt"],
    ] as const
  ).map(([status, name]) =>
    boolSetting({
      key: `board.archive.${status}`,
      scope: "both",
      default: true,
      label: `Archivieren: ${name}`,
      description: "Aus: Aufgaben in diesem Zustand bleiben auf dem Board (nur durch die Kartenzahl begrenzt).",
      section: "board",
    }),
  ),
  stringSetting({
    key: "auth.oidc.issuer",
    scope: "global",
    default: "",
    maxLength: 300,
    format: "https-url",
    label: "OIDC-Issuer",
    description:
      "Adresse des OIDC-Anbieters (Issuer), z. B. https://id.example.org/realms/quine. Nur https; http nur für localhost, 127.0.0.1 und [::1]. Ohne Query, Fragment und Zugangsdaten. Der Wert wird exakt verglichen (auch ein abschließender /). Leer (Standard): OIDC-Anmeldung aus. Wirkt nach einem Neustart. Client-ID und Client-Secret stehen nur in der .env oder im Tresor.",
    section: "auth-oidc",
    messages: { string: "auth.oidc.issuer muss ein Text sein" },
  }),
  oidcNameSetting(
    "auth.oidc.usernameClaim",
    "preferred_username",
    "OIDC: Claim für den Benutzernamen",
    "Name des Claims im ID-Token, aus dem der Benutzername stammt. Nur sichtbare Zeichen ohne Leerzeichen. Standard: preferred_username. Wirkt nach einem Neustart.",
    false,
  ),
  oidcNameSetting(
    "auth.oidc.groupsClaim",
    "groups",
    "OIDC: Claim für die Gruppen",
    "Name des Claims im ID-Token, der die Gruppen des Benutzers enthält. Nur sichtbare Zeichen ohne Leerzeichen. Standard: groups. Wirkt nach einem Neustart.",
    false,
  ),
  oidcNameSetting(
    "auth.oidc.groupsScope",
    "",
    "OIDC: Scope für die Gruppen",
    "Zusätzlicher Scope, den Quine anfordert, damit der Anbieter Gruppen liefert (z. B. groups). Nur sichtbare Zeichen ohne Leerzeichen. Leer (Standard): kein zusätzlicher Scope. Wirkt nach einem Neustart.",
    true,
  ),
  stringSetting({
    key: "scm.branchTemplate",
    scope: "project",
    default: DEFAULT_BRANCH_TEMPLATE,
    maxLength: 200,
    format: "liquid-template",
    label: "Vorlage für Branch-Namen",
    description:
      "LiquidJS-Vorlage, z. B. {{ ticket.id }}-{{ title | words: 10 }}. Variablen: ticket.id, ticket.key, task.id, title, project.slug, kind. Filter: words: n, chars: n, slug und die eingebauten von Liquid. Das Ergebnis wird zum Slug mit Präfix quine/ (höchstens 60 Zeichen). Der Standard ergibt quine/<task-id>. Der Name wird beim ersten Build festgelegt.",
    section: "scm",
    messages: { string: "scm.branchTemplate muss ein Text sein" },
  }),
];

/** Deutsche Meldungen auch für unbekannte Schlüssel. */
const errorMap: z.ZodErrorMap = (issue, ctx) => {
  if (issue.code === "unrecognized_keys") return { message: `Unbekannte Einstellung: ${issue.keys.join(", ")}` };
  return { message: ctx.defaultError };
};

const hasGlobal = (e: Pick<SettingDef, "scope">): boolean => e.scope !== "project";
const hasProject = (e: Pick<SettingDef, "scope">): boolean => e.scope !== "global";
const publicDef = ({ schema: _schema, ...rest }: SettingDef): PublicSettingDef => rest;

type Values = Record<string, SettingValue>;
/** Wert je Worker (nur im Server, `workers.<id>`) */
interface WorkerValues {
  "worker.concurrency"?: number;
}
/** Vorgemerkter alter globaler Wert von `worker.concurrency` (Migration); `until` = ISO-Zeitpunkt, bis zu dem sich Worker ihn abholen */
interface Legacy {
  workerConcurrency: number;
  until: string;
  /** Kennungen, die per UI zurückgesetzt wurden und die Vormerkung nicht mehr bekommen */
  handled?: string[];
}
interface Stored {
  global: Values;
  projects: Record<Id, Values>;
  workers: Record<Id, WorkerValues>;
  legacy?: Legacy;
}

const concurrencyValue = z.number().int().min(1).max(MAX_CONCURRENCY);
const workerValuesSchema = z.object({ [WORKER_CONCURRENCY_KEY]: concurrencyValue.optional() }).strict();
const legacySchema = z.object({ workerConcurrency: concurrencyValue, until: z.string(), handled: z.array(z.string()).optional() }).strict();
const workerIdSchema = z.string().regex(WORKER_ID_PATTERN, WORKER_ID_MESSAGE);
const workerConcurrencyPatchSchema = z
  .object({
    [WORKER_CONCURRENCY_KEY]: z
      .number({ invalid_type_error: "worker.concurrency muss eine Zahl sein", required_error: "worker.concurrency fehlt (Zahl oder null)" })
      .int("worker.concurrency muss eine ganze Zahl sein")
      .min(1, "worker.concurrency muss mindestens 1 sein")
      .max(MAX_CONCURRENCY, `worker.concurrency darf höchstens ${MAX_CONCURRENCY} sein`)
      .nullable(),
  })
  .strict();
/** Änderungen: `null` setzt zurück, `undefined` lässt unberührt */
type Changes = Record<string, SettingValue | null | undefined>;

/** Alles, was aus dem Register folgt: Schemas für Datei, Änderung und Projektwerte (alle strict). */
function buildSchemas(registry: readonly SettingDef[]) {
  const shape = (pick: (e: SettingDef) => boolean, wrap: (s: z.ZodType<SettingValue>) => z.ZodTypeAny) =>
    Object.fromEntries(registry.filter(pick).map((e) => [e.key, wrap(e.schema)]));
  const stored = (pick: (e: SettingDef) => boolean) => shape(pick, (s) => s.optional());
  const patch = (pick: (e: SettingDef) => boolean) => shape(pick, (s) => s.nullable().optional());
  return {
    stored: z
      .object({
        global: z.object(stored(hasGlobal)).strict().default({}),
        projects: z.record(z.object(stored(hasProject)).strict()).default({}),
        workers: z.record(workerValuesSchema).default({}),
        legacy: legacySchema.optional(),
      })
      .strict(),
    patch: z.object({ ...patch(hasGlobal), projects: z.record(z.object(patch(hasProject)).strict()).optional() }).strict(),
    projectPatch: z.object(patch(hasProject)).strict(),
  };
}

/** Was der Worker meldet: der wirksame Wert und woher er kommt (Sicht des Workers). */
const sourceSchema = z.enum(["env", "file", "default"]);
const effectiveValue = z.object({ value: z.number().finite(), source: sourceSchema }).strict();
/** Ein laufender Job, wie der Worker ihn meldet (der Server ordnet Jobs keinem Worker zu). */
const runningJobSchema = z
  .object({
    jobId: z.string().min(1).max(200),
    runId: z.string().min(1).max(200),
    taskId: z.string().min(1).max(200),
    kind: z.string().min(1).max(100),
    startedAt: z.string().min(1).max(40),
  })
  .strict();
export const MAX_REPORTED_JOBS = 100;
/** Gründe im Selbsttest des Sandbox-Netzes (fester Wertevorrat; Hostnamen und Gründe kommen vom Worker und erscheinen in der Web-UI) */
export const NET_REASONS = ["not-allowed", "not-public", "dns", "timeout", "port", "error", "not-checked"] as const;
export const MAX_NET_HOSTS = 100;
const sandboxNetSchema = z
  .object({
    checkedAt: z.string().min(1).max(40),
    ok: z.boolean(),
    npmAllowed: z.boolean(),
    hosts: z
      .array(z.object({ host: z.string().min(1).max(255), ok: z.boolean(), reason: z.enum(NET_REASONS).optional() }).strict())
      .max(MAX_NET_HOSTS),
    error: z.string().max(300).optional(),
  })
  .strict();
export type SandboxNetReport = z.infer<typeof sandboxNetSchema>;
/** Freier Platz des Workers: nur Labels (`docker`/`data`), keine Pfade (additiv; ältere Worker melden ihn nicht) */
export const MAX_DISK_ENTRIES = 10;
const diskReportSchema = z
  .object({
    entries: z
      .array(
        z
          .object({
            label: z.string().min(1).max(40),
            freeBytes: z.number().finite().min(0),
            totalBytes: z.number().finite().min(0),
            freePercent: z.number().finite().min(0).max(100),
          })
          .strict(),
      )
      .max(MAX_DISK_ENTRIES),
    /** Nimmt der Worker neue Jobs an? `false` = Platz unter der Grenze */
    accepting: z.boolean(),
    /** Grenze in Prozent frei (0 = Prüfung aus) */
    minFreePercent: z.number().finite().min(0).max(100).optional(),
  })
  .strict();
export type DiskReport = z.infer<typeof diskReportSchema>;
/** Last des Rechners, auf dem der Worker läuft (additiv; alles optional, ältere Worker melden sie nicht) */
const hostReportSchema = z
  .object({
    cpuPercent: z.number().finite().min(0).max(100).optional(),
    memTotalBytes: z.number().finite().min(0).optional(),
    memFreeBytes: z.number().finite().min(0).optional(),
    containers: z.number().int().min(0).optional(),
  })
  .strict();
export type HostReport = z.infer<typeof hostReportSchema>;
const sandboxCleanupSchema = z
  .object({
    removedTotal: z.number().int().min(0),
    failedTotal: z.number().int().min(0),
    /** ISO-Zeit des letzten Laufs (fehlt, solange keiner lief) */
    lastSweepAt: z.string().min(1).max(40).optional(),
  })
  .strict();
export type SandboxCleanupReport = z.infer<typeof sandboxCleanupSchema>;
export const workerReportSchema = z
  .object({
    workerId: z.string().trim().min(1).max(100).default("worker"),
    effective: z
      .object({
        [WORKER_CONCURRENCY_KEY]: effectiveValue,
        "agent.timeoutMs": effectiveValue,
        "agent.maxTimeoutMs": z.number().finite().nullable().optional(),
      })
      .strict(),
    /** Laufende Jobs dieses Workers (optional; ältere Worker melden sie nicht) */
    jobs: z.array(runningJobSchema).max(MAX_REPORTED_JOBS).optional(),
    /** Ergebnis des Selbsttests des Sandbox-Netzes (optional; ältere Worker melden es nicht) */
    sandboxNet: sandboxNetSchema.optional(),
    /** Freier Platz und Annahme neuer Jobs (optional; ältere Worker melden es nicht) */
    disk: diskReportSchema.optional(),
    /** CPU, RAM und Container des Rechners (optional; ältere Worker melden sie nicht) */
    host: hostReportSchema.optional(),
    /** Zähler des Aufräumens verwaister Sandboxes (optional) */
    sandboxCleanup: sandboxCleanupSchema.optional(),
    /** Build-Commit des Workers (7 bis 40 Hexzeichen; optional, ältere Worker melden ihn nicht) */
    buildSha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional(),
    /** Namen der Agent-Zugangsdaten, die in der Umgebung (`.env`) des Workers gesetzt sind; nur Namen, nie Werte (Entscheidung 0048; optional) */
    agentSecretsEnv: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,60}$/)).max(50).optional(),
  })
  .strict();
export type WorkerReport = z.infer<typeof workerReportSchema>;
export type RunningJob = z.infer<typeof runningJobSchema>;

export interface WorkerSettingsView {
  workerId: string;
  /** Zeitpunkt der letzten Meldung (ISO) */
  reportedAt: string;
  effective: WorkerReport["effective"];
  /** Laufende Jobs laut Meldung des Workers (leer, wenn er keine meldet) */
  jobs: RunningJob[];
  /** Letztes Ergebnis des Selbsttests des Sandbox-Netzes (fehlt, solange der Worker keins gemeldet hat) */
  sandboxNet?: SandboxNetReport;
  /** Freier Platz laut letzter Meldung (fehlt bei älteren Workern) */
  disk?: DiskReport;
  /** CPU, RAM und Container laut letzter Meldung (fehlt bei älteren Workern) */
  host?: HostReport;
  /** Zähler des Aufräumens verwaister Sandboxes (fehlt bei älteren Workern) */
  sandboxCleanup?: SandboxCleanupReport;
  /** Build-Commit laut Meldung (fehlt bei älteren Workern oder unbekanntem Stand) */
  buildSha?: string;
  /** In der UI für diesen Worker gesetzte Kapazität (`null` = nicht gesetzt; dann gilt Umgebung/Datei, sonst 1) */
  concurrencyUi: number | null;
  /** Meldung jünger als `WORKER_UNREACHABLE_MS` (vom Server berechnet) */
  reachable: boolean;
}

/**
 * Wirksame Kapazität eines Workers, wie der Worker selbst rechnet: UI-Wert (auf `MAX_CONCURRENCY` begrenzt) vor Grundwert
 * der Meldung (Umgebung/Datei/Standard, nicht begrenzt), bei alten Meldungen ohne Feld `DEFAULT_WORKER_CONCURRENCY`.
 */
export function effectiveWorkerCapacity(report: Pick<WorkerSettingsView, "concurrencyUi" | "effective">): number {
  return workerCapacityInfo(report).value;
}

/** Wie `effectiveWorkerCapacity`, zusätzlich mit Quelle (`ui`, `env`, `file`, `default`) */
export function workerCapacityInfo(report: Pick<WorkerSettingsView, "concurrencyUi" | "effective">): { value: number; source: string } {
  if (report.concurrencyUi != null) return { value: Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(report.concurrencyUi))), source: "ui" };
  const base = (report.effective as Partial<WorkerReport["effective"]> | undefined)?.[WORKER_CONCURRENCY_KEY];
  if (base && Number.isFinite(base.value) && base.value >= 1) return { value: base.value, source: base.source };
  return { value: DEFAULT_WORKER_CONCURRENCY, source: "default" };
}

/** Antwort von `GET /api/settings` (rein additiv erweitert um `registry` und `sections`) */
export interface SettingsView {
  /** In der UI gesetzte globale Werte (`null` = nicht gesetzt) und der Standard, je Einstellung mit Bereich global */
  global: Record<string, { ui: SettingValue | null; default: SettingValue }>;
  /** Werte je Projekt; nur Projekte mit gesetztem Wert */
  projects: Record<Id, Values>;
  /** Letzte Meldungen der Worker (nur Arbeitsspeicher, jüngste zuerst; ältere als `WORKER_REPORT_TTL_MS` fallen weg) */
  workers: WorkerSettingsView[];
  /** Kapazität je Worker: UI-Werte aller Kennungen mit gesetztem Wert (auch nicht gemeldeter), Standard und Grenzen */
  workerConcurrency: { ui: Record<Id, number>; default: number; min: number; max: number };
  /** Zuweisung: je Worker-Kennung die Projekte, die ihn ausdrücklich erlauben (auch Kennungen, die nie gemeldet haben) */
  workerAssignments: Record<string, Id[]>;
  /** Messaging-Endpunkt für die Teams-Bot-Registrierung aus `chat.teams.publicUrl` (nur Anzeige); fehlt ohne Adresse */
  teamsMessagingEndpoint?: string;
  /** Das Register ohne Schema (Typ und Grenzen stehen im Eintrag) */
  registry: PublicSettingDef[];
  sections: SettingsSectionDef[];
}

/** Woher der wirksame Wert eines Projekts kommt (Vorrang von oben nach unten) */
export type ValueSource = "project" | "global" | "worker" | "default";

export type ProjectSettingEntry = PublicSettingDef & {
  /** Wirksamer Wert für das Projekt */
  value: SettingValue;
  source: ValueSource;
  /** Bei `source: "worker"`: woher der Worker den Wert hat */
  workerSource?: z.infer<typeof sourceSchema>;
  /** Projektwert (`null` = nicht gesetzt) */
  own: SettingValue | null;
  /** Globaler UI-Wert (`null` = nicht gesetzt oder Einstellung nur je Projekt) */
  global: SettingValue | null;
};

/** Antwort von `POST /worker/settings`: nur die UI-Werte (`null` = nicht gesetzt) */
export interface WorkerSettingsReply {
  values: Record<string, SettingValue | null>;
  projects: Record<Id, Values>;
  /** Die Web-UI hat den Selbsttest des Sandbox-Netzes angefordert (ISO); fehlt, wenn nie angefordert */
  selfTestRequestedAt?: string;
}

export interface ResolvedSetting<T extends SettingValue> {
  value: T;
  source: ValueSource;
  workerSource?: z.infer<typeof sourceSchema>;
}

/** Ohne Meldung seit so langer Zeit gilt ein Worker als nicht erreichbar */
export const WORKER_UNREACHABLE_MS = 5 * 60_000;
/** Ohne Meldung seit so langer Zeit gilt ein Worker für den Hinweis „Kein zugewiesener Worker erreichbar“ als nicht erreichbar (bewusst getrennt von `WORKER_UNREACHABLE_MS`) */
export const WORKER_ASSIGN_STALE_MS = 10 * 60_000;
/** So lange hält der Server Meldungen im Arbeitsspeicher (länger als `WORKER_UNREACHABLE_MS`, damit „nicht erreichbar“ sichtbar bleibt) */
export const WORKER_REPORT_TTL_MS = 60 * 60_000;

const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/;

const issueDetails = (error: z.ZodError): string[] => error.issues.map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`);

/** Höchstzahl Verlaufseinträge je Speichern der Agenten */
const MAX_AGENT_CHANGES = 100;
export interface AgentChange {
  agentId: string;
  action: "set" | "reset";
  field?: string;
  old?: string;
  new?: string;
  promptLength?: number;
}

export class SettingsService {
  private readonly path: string;
  private state: Stored = { global: {}, projects: {}, workers: {} };
  private loaded: Promise<void> | undefined;
  /** Schreibvorgänge nacheinander, damit sich gleichzeitige PATCH-Anfragen nicht überschreiben */
  private queue: Promise<unknown> = Promise.resolve();
  private selfTestRequestedAt: string | undefined;
  private readonly reports = new Map<string, Omit<WorkerSettingsView, "reachable" | "concurrencyUi">>();
  private readonly schemas: ReturnType<typeof buildSchemas>;

  constructor(
    dataDir: string,
    private readonly log: Logger,
    private readonly projectExists: (id: Id) => Promise<boolean>,
    private readonly now: () => Date = () => new Date(),
    /** Das Register; Tests übergeben ein erweitertes */
    private readonly registry: readonly SettingDef[] = REGISTRY,
    /** Verlauf der Änderungen an `prompts.*` (ohne: keiner) */
    private readonly history?: SettingsHistory,
  ) {
    this.path = join(dataDir, "settings.json");
    this.schemas = buildSchemas(registry);
  }

  /** Liest die Datei (einmal). Fehlt sie oder ist sie kaputt: leer; eine kaputte Datei bleibt bis zum nächsten PATCH unverändert. */
  load(): Promise<void> {
    this.loaded ??= this.read();
    return this.loaded;
  }

  private async read(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log.warn("settings.json konnte nicht gelesen werden; es gelten die Standardwerte", { message: (error as Error).message });
      return;
    }
    try {
      const raw: unknown = JSON.parse(text);
      // Alter globaler Wert von worker.concurrency: vor der strengen Prüfung herausnehmen, sonst verwürfe sie die ganze Datei.
      let old: unknown;
      let hadOld = false;
      const rawGlobal = raw !== null && typeof raw === "object" ? (raw as { global?: unknown }).global : undefined;
      if (rawGlobal !== null && typeof rawGlobal === "object" && WORKER_CONCURRENCY_KEY in rawGlobal) {
        old = (rawGlobal as Record<string, unknown>)[WORKER_CONCURRENCY_KEY];
        delete (rawGlobal as Record<string, unknown>)[WORKER_CONCURRENCY_KEY];
        hadOld = true;
      }
      const parsed = this.schemas.stored.safeParse(raw, { errorMap });
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      this.state = parsed.data as Stored;
      if (hadOld) await this.migrateLegacy(old);
    } catch (error) {
      this.log.warn("settings.json ist ungültig und wird ignoriert; es gelten die Standardwerte", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Migration: der alte globale Wert `worker.concurrency` wird für jeden Worker übernommen und gelöscht. Beim Start ist kein Worker
   * gemeldet (Meldungen nur im Arbeitsspeicher): Kennungen aus `workers` ohne Wert bekommen ihn sofort, der Rest als Vormerkung
   * (`legacy`) für Worker, die sich innerhalb von `WORKER_REPORT_TTL_MS` melden (einmal je Kennung).
   */
  private async migrateLegacy(old: unknown): Promise<void> {
    const parsed = concurrencyValue.safeParse(old);
    if (!parsed.success) {
      this.log.warn("Globaler Wert worker.concurrency ist ungültig und wird gelöscht, ohne ihn für Worker zu übernehmen", { wert: String(old) });
    } else {
      this.log.info(`Globaler Wert worker.concurrency=${parsed.data} wird für jeden Worker übernommen und gelöscht`, { wert: parsed.data });
      this.adoptLegacy(this.state, parsed.data, this.now());
    }
    try {
      await this.write(this.state);
    } catch (error) {
      this.log.warn("settings.json konnte nach der Migration nicht geschrieben werden", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Setzt `value` für alle Kennungen ohne eigenen Wert und merkt ihn für später meldende Worker vor. */
  private adoptLegacy(target: Stored, value: number, at: Date): void {
    for (const [id, own] of Object.entries(target.workers)) if (own[WORKER_CONCURRENCY_KEY] === undefined) target.workers[id] = { ...own, [WORKER_CONCURRENCY_KEY]: value };
    target.legacy = { workerConcurrency: value, until: new Date(at.getTime() + WORKER_REPORT_TTL_MS).toISOString() };
  }

  async view(): Promise<SettingsView> {
    await this.load();
    const global: SettingsView["global"] = {};
    for (const def of this.registry.filter(hasGlobal)) global[def.key] = { ui: this.state.global[def.key] ?? null, default: def.default };
    const ui: Record<Id, number> = {};
    for (const [id, own] of Object.entries(this.state.workers)) if (own[WORKER_CONCURRENCY_KEY] !== undefined) ui[id] = own[WORKER_CONCURRENCY_KEY];
    return {
      global,
      projects: this.projectValues(),
      workers: this.workers(),
      workerConcurrency: { ui, default: DEFAULT_WORKER_CONCURRENCY, min: 1, max: MAX_CONCURRENCY },
      workerAssignments: this.workerAssignments(),
      registry: this.registry.map(publicDef),
      sections: SECTIONS.map((s) => ({ ...s })),
      ...this.teamsEndpoint(),
    };
  }

  /** Messaging-Endpunkt aus `chat.teams.publicUrl` (nur Anzeige); leer ohne Adresse */
  private teamsEndpoint(): { teamsMessagingEndpoint?: string } {
    const value = this.state.global["chat.teams.publicUrl"];
    const endpoint = typeof value === "string" ? teamsMessagingEndpoint(value) : undefined;
    return endpoint === undefined ? {} : { teamsMessagingEndpoint: endpoint };
  }

  /** Erlaubte Worker des Projekts (wirksamer Wert von `workers.allowed`); leer = jeder Worker */
  allowedWorkers(projectId: Id): string[] {
    const def = this.registry.find((d) => d.key === "workers.allowed");
    return parseAllowedWorkers(def?.type === "string" ? this.resolve(def, projectId).value : "");
  }

  /** Aufgelöste Betriebszeit des Projekts (`schedule.*`); ohne Fenster ist immer offen */
  scheduleOf(projectId: Id): ScheduleConfig {
    const text = (key: string): string => {
      const def = this.registry.find((d) => d.key === key);
      return def?.type === "string" ? this.resolve(def, projectId).value : "";
    };
    const applyDef = this.registry.find((d) => d.key === "schedule.applyTo");
    const applyTo = (applyDef?.type === "choice" ? this.resolve(applyDef, projectId).value : "both") as ScheduleApplyTo;
    return { windows: parseWindows(text("schedule.windows")), timezone: resolveTimeZone(text("schedule.timezone")), applyTo };
  }

  /** Zuweisung des Projekts und ob mindestens ein erlaubter Worker innerhalb von `WORKER_ASSIGN_STALE_MS` gemeldet hat (leere Liste = immer erreichbar) */
  assignmentOf(projectId: Id): { allowed: string[]; reachable: boolean } {
    const allowed = this.allowedWorkers(projectId);
    if (allowed.length === 0) return { allowed, reachable: true };
    const now = this.now().getTime();
    const reachable = allowed.some((id) => {
      const report = this.reports.get(id);
      return report !== undefined && now - Date.parse(report.reportedAt) < WORKER_ASSIGN_STALE_MS;
    });
    return { allowed, reachable };
  }

  /** Die gemeldeten Worker (lesend, für die Warteschlange) */
  workerReports(): WorkerSettingsView[] {
    return this.workers();
  }

  /** Je Worker-Kennung die Projekte, die ihn ausdrücklich nennen */
  workerAssignments(): Record<string, Id[]> {
    const out: Record<string, Id[]> = {};
    for (const projectId of Object.keys(this.state.projects)) for (const id of this.allowedWorkers(projectId)) (out[id] ??= []).push(projectId);
    return out;
  }

  /** In der UI gesetzte Kapazität dieses Workers (`null` = nicht gesetzt) */
  workerConcurrency(workerId: string): number | null {
    return this.state.workers[workerId]?.[WORKER_CONCURRENCY_KEY] ?? null;
  }

  /** Nur die UI-Werte, für den Worker mit dieser Kennung (`worker.concurrency` ist sein eigener Wert). */
  async forWorker(workerId?: string): Promise<WorkerSettingsReply> {
    await this.load();
    const values: WorkerSettingsReply["values"] = {};
    for (const def of this.registry.filter(hasGlobal)) values[def.key] = this.state.global[def.key] ?? null;
    values[WORKER_CONCURRENCY_KEY] = workerId === undefined ? null : this.workerConcurrency(workerId);
    return { values, projects: this.projectValues(), ...(this.selfTestRequestedAt !== undefined ? { selfTestRequestedAt: this.selfTestRequestedAt } : {}) };
  }

  /** „Netz jetzt prüfen“: merkt den Zeitpunkt; die Worker holen ihn mit der nächsten Abfrage (nur Arbeitsspeicher). */
  requestSelfTest(): string {
    this.selfTestRequestedAt = this.now().toISOString();
    return this.selfTestRequestedAt;
  }

  /**
   * Merkt sich die Meldung eines Workers (nur im Arbeitsspeicher) und antwortet mit den UI-Werten. Ein Worker ohne eigenen Wert
   * bekommt einmal den vorgemerkten alten globalen Wert (Migration), solange die Frist läuft.
   */
  async report(input: WorkerReport): Promise<WorkerSettingsReply> {
    await this.load();
    this.reports.set(input.workerId, { workerId: input.workerId, reportedAt: this.now().toISOString(), effective: input.effective, jobs: input.jobs ?? [], ...(input.sandboxNet ? { sandboxNet: input.sandboxNet } : {}), ...(input.disk ? { disk: input.disk } : {}), ...(input.host ? { host: input.host } : {}), ...(input.sandboxCleanup ? { sandboxCleanup: input.sandboxCleanup } : {}), ...(input.buildSha ? { buildSha: input.buildSha.toLowerCase() } : {}) });
    await this.adoptForReporter(input.workerId);
    return this.forWorker(input.workerId);
  }

  private async adoptForReporter(workerId: string): Promise<void> {
    const legacy = this.state.legacy;
    if (!legacy || legacy.handled?.includes(workerId) || !workerIdSchema.safeParse(workerId).success) return;
    const expired = Date.parse(legacy.until) <= this.now().getTime();
    if (!expired && this.state.workers[workerId]?.[WORKER_CONCURRENCY_KEY] !== undefined) return;
    try {
      await this.change((next) => {
        if (!next.legacy) return;
        if (Date.parse(next.legacy.until) <= this.now().getTime()) delete next.legacy;
        else if (next.legacy.handled?.includes(workerId)) return;
        else if (next.workers[workerId]?.[WORKER_CONCURRENCY_KEY] === undefined) next.workers[workerId] = { ...next.workers[workerId], [WORKER_CONCURRENCY_KEY]: next.legacy.workerConcurrency };
      });
    } catch (error) {
      this.log.warn("Migration von worker.concurrency konnte nicht gespeichert werden", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Setzt (1 bis 8) oder löscht (`null`) die Kapazität eines Workers; atomar über die Schreib-Warteschlange. Antwort: neue Sicht. */
  async setWorkerConcurrency(workerId: string, raw: unknown): Promise<SettingsView> {
    const id = workerIdSchema.safeParse(workerId);
    if (!id.success) throw new ApiError(400, "invalid_worker_id", id.error.issues[0]?.message ?? "Ungültige Worker-Kennung");
    const parsed = workerConcurrencyPatchSchema.safeParse(raw, { errorMap });
    if (!parsed.success) throw this.invalid(parsed.error);
    const value = parsed.data[WORKER_CONCURRENCY_KEY];
    await this.change((next) => {
      if (value === null) {
        delete next.workers[workerId];
        if (next.legacy && !next.legacy.handled?.includes(workerId)) next.legacy.handled = [...(next.legacy.handled ?? []), workerId];
      } else {
        next.workers[workerId] = { [WORKER_CONCURRENCY_KEY]: value };
      }
    });
    return this.view();
  }

  /** Ändert den Stand in der Schreib-Warteschlange (Kopie, schreiben, dann übernehmen). */
  private async change(mutate: (next: Stored) => void): Promise<void> {
    const job = this.queue.then(async () => {
      await this.load();
      const next: Stored = structuredClone(this.state);
      mutate(next);
      await this.write(next);
      this.state = next;
    });
    this.queue = job.catch(() => undefined);
    await job;
  }

  /**
   * Wirksamer Wert und Quelle. Vorrang: Projektwert > globaler UI-Wert > Wert des Workers > Standard. Bei Einstellungen
   * nur mit Bereich `project` entfällt der globale Wert; bei nur globalen der Projektwert.
   */
  resolve(def: IntSettingDef, projectId?: Id): ResolvedSetting<number>;
  resolve(def: BoolSettingDef, projectId?: Id): ResolvedSetting<boolean>;
  resolve(def: StringSettingDef, projectId?: Id): ResolvedSetting<string>;
  resolve(def: ChoiceSettingDef, projectId?: Id): ResolvedSetting<string>;
  resolve(def: SettingDef, projectId?: Id): ResolvedSetting<SettingValue>;
  resolve(def: SettingDef, projectId?: Id): ResolvedSetting<SettingValue> {
    const own = projectId !== undefined && hasProject(def) ? this.state.projects[projectId]?.[def.key] : undefined;
    if (own !== undefined) return { value: own, source: "project" };
    const global = hasGlobal(def) ? this.state.global[def.key] : undefined;
    if (global !== undefined) return { value: global, source: "global" };
    // Nur Zahlen meldet der Worker; Schalter, Texte und Auswahl haben keinen Wert des Workers.
    if (def.type !== "int") return { value: def.default, source: "default" };
    const reported = (this.workers().find((w) => w.reachable)?.effective as Record<string, unknown> | undefined)?.[def.key];
    const parsed = effectiveValue.safeParse(reported);
    if (parsed.success) return { value: parsed.data.value, source: "worker", workerSource: parsed.data.source };
    return { value: def.default, source: "default" };
  }

  /** Nur lesend (Export, Entscheidung 0024): die in der UI gesetzten Werte, global und je Projekt (Kopie, ohne Meldungen der Worker). */
  async exportValues(): Promise<{ global: Record<string, SettingValue>; projects: Record<Id, Record<string, SettingValue>>; workers: Record<Id, Record<string, number>> }> {
    await this.load();
    return structuredClone({ global: this.state.global, projects: this.state.projects, workers: this.state.workers as Record<Id, Record<string, number>> });
  }

  /**
   * Schreibend (Import, Entscheidung 0024): ersetzt die UI-Werte (`global`: alle globalen; je Projekt: alle dieses Projekts)
   * durch die der Datei. Nicht gesetzte Teile (`global` fehlt) bleiben. Werte, die das Register dieser Version nicht kennt oder
   * nicht annimmt, entfallen und werden zurückgegeben (`dropped`, nur Schlüssel). Schreibt über dieselbe Warteschlange wie die API, atomar.
   */
  async importValues(input: {
    global?: Record<string, SettingValue>;
    projects: Record<Id, Record<string, SettingValue>>;
    /** Kapazität je Worker (nur Kennungen und Werte, die diese Version annimmt) */
    workers?: Record<Id, Record<string, SettingValue>>;
  }): Promise<{ dropped: string[] }> {
    const dropped: string[] = [];
    // Alter globaler Schlüssel (Datei einer älteren Version): Migration statt Verwerfen (siehe `migrateLegacy`).
    let legacyValue: number | undefined;
    let globalInput = input.global;
    if (globalInput !== undefined && WORKER_CONCURRENCY_KEY in globalInput) {
      const { [WORKER_CONCURRENCY_KEY]: old, ...rest } = globalInput;
      globalInput = rest;
      const parsedOld = concurrencyValue.safeParse(old);
      if (parsedOld.success) legacyValue = parsedOld.data;
      else dropped.push(WORKER_CONCURRENCY_KEY);
    }
    const workers: Record<Id, WorkerValues> = {};
    for (const [id, values] of Object.entries(input.workers ?? {})) {
      const parsedValues = workerIdSchema.safeParse(id).success ? workerValuesSchema.safeParse(values) : undefined;
      if (parsedValues?.success) workers[id] = parsedValues.data;
      else dropped.push(`${id}:${Object.keys(values).join(",")}`);
    }
    const valid = (values: Record<string, SettingValue>, schema: z.ZodTypeAny, where: string): Values => {
      const out: Values = {};
      for (const [key, value] of Object.entries(values)) {
        if (schema.safeParse({ [key]: value }, { errorMap }).success) out[key] = value;
        else dropped.push(`${where}${key}`);
      }
      return out;
    };
    const global = globalInput === undefined ? undefined : valid(globalInput, this.schemas.patch, "");
    const projects: Record<Id, Values> = {};
    for (const [id, values] of Object.entries(input.projects)) {
      if (!SAFE_PROJECT_ID.test(id)) {
        dropped.push(...Object.keys(values).map((k) => `${id}:${k}`));
        continue;
      }
      projects[id] = valid(values, this.schemas.projectPatch, `${id}:`);
    }
    const job = this.queue.then(async () => {
      await this.load();
      const next: Stored = structuredClone(this.state);
      if (global !== undefined) next.global = global;
      if (input.workers !== undefined) next.workers = workers;
      if (legacyValue !== undefined) {
        this.adoptLegacy(next, legacyValue, this.now());
        this.log.info(`Globaler Wert worker.concurrency=${legacyValue} aus dem Import wird für jeden Worker übernommen und gelöscht`, { wert: legacyValue });
      }
      for (const [id, values] of Object.entries(projects)) {
        if (Object.keys(values).length === 0) delete next.projects[id];
        else next.projects[id] = values;
      }
      await this.write(next);
      this.state = next;
    });
    this.queue = job.catch(() => undefined);
    await job;
    return { dropped };
  }

  /** Einträge mit Bereich `project` samt Werten und Quelle (für `GET /api/projects/:id/settings`). */
  async projectEntries(projectId: Id): Promise<ProjectSettingEntry[]> {
    await this.load();
    return this.registry.filter(hasProject).map((def) => {
      const resolved = this.resolve(def, projectId);
      return {
        ...publicDef(def),
        ...resolved,
        own: this.state.projects[projectId]?.[def.key] ?? null,
        global: hasGlobal(def) ? (this.state.global[def.key] ?? null) : null,
      };
    });
  }

  /** Prüft einen Body für `PATCH /api/projects/:id/settings` (nur Registerwerte); 400 bei Fehlern, noch ohne Schreiben. */
  parseProjectValues(raw: unknown): Changes {
    const parsed = this.schemas.projectPatch.safeParse(raw, { errorMap });
    if (!parsed.success) throw this.invalid(parsed.error);
    return parsed.data as Changes;
  }

  /** Schreibt vorab geprüfte Projektwerte (`parseProjectValues`). */
  async updateProjectValues(projectId: Id, changes: Changes, actor?: Actor): Promise<void> {
    await this.recordHistory(await this.commit({}, { [projectId]: changes }), actor);
  }

  /** Verlauf eines Projekts (neueste zuerst); ohne Verlauf leer. */
  async historyOf(projectId: Id): Promise<HistoryEntry[]> {
    // Texte der Agenten-Einträge liefert nur `agentHistoryOf` (strengeres Recht)
    return ((await this.history?.list(projectId)) ?? []).map(({ field: _f, old: _o, new: _n, ...rest }) => rest);
  }

  /** Verlauf der Agenten eines Projekts (Schlüssel `agents:<id>`), neueste zuerst; `agentId` filtert auf einen Agenten. */
  async agentHistoryOf(projectId: Id, agentId?: string): Promise<HistoryEntry[]> {
    const list = (await this.history?.list(projectId)) ?? [];
    return list.filter((e) => (agentId === undefined ? e.key.startsWith("agents:") : e.key === `agents:${agentId}`));
  }

  /**
   * Trägt Änderungen an den Agenten eines Projekts in den Verlauf ein (Schlüssel `agents:<id>`), je Feld ein Eintrag.
   * Texte werden gekürzt gespeichert (`clipHistoryValue`); höchstens `MAX_AGENT_CHANGES` Einträge je Aufruf.
   */
  async recordAgentChanges(projectId: Id, changes: AgentChange[], actor: Actor | undefined): Promise<void> {
    const entries = changes.slice(0, MAX_AGENT_CHANGES).map((c): HistoryEntry => ({
      key: `agents:${c.agentId}`,
      action: c.action,
      ...(c.field === undefined ? {} : { field: c.field }),
      ...(c.old === undefined ? {} : { old: clipHistoryValue(c.old) }),
      ...(c.new === undefined ? {} : { new: clipHistoryValue(c.new) }),
      ...(c.promptLength === undefined ? {} : { length: c.promptLength }),
      by: "",
      byId: "",
      at: "",
    }));
    await this.recordHistory({ [projectId]: entries }, actor);
  }

  private async recordHistory(entries: Record<Id, HistoryEntry[]>, actor: Actor | undefined): Promise<void> {
    if (!this.history) return;
    const at = this.now().toISOString();
    for (const [id, list] of Object.entries(entries)) {
      await this.history.record(id, list.map((e) => ({ ...e, by: actor?.displayName ?? "system", byId: actor?.id ?? "system", at })));
    }
  }

  /**
   * Ändert eine Teilmenge; `null` setzt zurück. Prüft vollständig, bevor etwas geschrieben wird (alles oder nichts).
   * Unbekannte Schlüssel: 400, unbekannte Projekt-ID: 404.
   */
  async update(raw: unknown, actor?: Actor): Promise<SettingsView> {
    const parsed = this.schemas.patch.safeParse(raw, { errorMap });
    if (!parsed.success) throw this.invalid(parsed.error);
    const { projects = {}, ...global } = parsed.data as Changes & { projects?: Record<Id, Changes> };
    for (const id of Object.keys(projects)) {
      if (!SAFE_PROJECT_ID.test(id) || !(await this.projectExists(id))) throw new ApiError(404, "not_found", `Projekt ${id} nicht gefunden`);
    }
    await this.recordHistory(await this.commit(global, projects), actor);
    return this.view();
  }

  private invalid(error: z.ZodError): ApiError {
    const details = issueDetails(error);
    return new ApiError(400, "invalid_settings", details[0] ?? "Ungültige Einstellungen", details);
  }

  /** Gibt die echten Änderungen an `prompts.*` je Projekt zurück (für den Verlauf); `by` und `at` setzt der Aufrufer. */
  private async commit(global: Changes, projects: Record<Id, Changes>): Promise<Record<Id, HistoryEntry[]>> {
    const changed: Record<Id, HistoryEntry[]> = {};
    // Schreiben nacheinander: jeder Auftrag baut auf dem Stand des vorigen auf.
    const job = this.queue.then(async () => {
      await this.load();
      const next: Stored = structuredClone(this.state);
      applyChanges(next.global, global);
      for (const [id, changes] of Object.entries(projects)) {
        const entry = { ...(next.projects[id] ?? {}) };
        const before = { ...entry };
        applyChanges(entry, changes);
        for (const key of Object.keys(changes).filter((k) => k.startsWith(HISTORY_KEY_PREFIX))) {
          if (before[key] === entry[key]) continue;
          const value = entry[key];
          (changed[id] ??= []).push({ key, action: typeof value === "string" ? "set" : "reset", ...(typeof value === "string" ? { length: value.length } : {}), by: "", byId: "", at: "" });
        }
        if (Object.keys(entry).length === 0) delete next.projects[id];
        else next.projects[id] = entry;
      }
      await this.write(next);
      this.state = next;
    });
    this.queue = job.catch(() => undefined);
    await job;
    return changed;
  }

  /** Temporäre Datei im selben Ordner, dann `rename`: ein Leser sieht nie eine halbe Datei. */
  private async write(state: Stored): Promise<void> {
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      // Leeres `workers` bleibt weg: Die Datei bleibt für ältere Versionen lesbar, solange niemand eine Kapazität je Worker setzt.
      const { workers, ...rest } = state;
      const out = { ...rest, ...(Object.keys(workers).length > 0 ? { workers } : {}) };
      await writeFile(tmp, `${JSON.stringify(out, null, 2)}\n`, "utf8");
      await rename(tmp, this.path);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private projectValues(): SettingsView["projects"] {
    return structuredClone(this.state.projects);
  }

  private workers(): WorkerSettingsView[] {
    const cutoff = this.now().getTime() - WORKER_REPORT_TTL_MS;
    for (const [id, report] of this.reports) if (Date.parse(report.reportedAt) < cutoff) this.reports.delete(id);
    const now = this.now().getTime();
    return [...this.reports.values()]
      .map((r) => ({ ...r, concurrencyUi: this.workerConcurrency(r.workerId), reachable: now - Date.parse(r.reportedAt) < WORKER_UNREACHABLE_MS }))
      .sort((a, b) => b.reportedAt.localeCompare(a.reportedAt) || a.workerId.localeCompare(b.workerId));
  }
}

function applyChanges(target: Values, changes: Changes): void {
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (value === null) delete target[key];
    else target[key] = value;
  }
}
