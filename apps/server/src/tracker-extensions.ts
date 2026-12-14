import type { Logger } from "@quine/plugin-sdk";
import type { AuditActor, AuditInput } from "./audit-log.js";
import { MAX_COMMENT, neutralize } from "./ticket-comment.js";

/**
 * Gemeinsames Erweiterungs-Interface für Tracker (Tickets anlegen, Sub-Issues, Blocker, Typ, Status).
 *
 * Es liegt bewusst außerhalb des SDK (`packages/plugin-sdk` bleibt unverändert, Muster `compareToBase`): Ein Tracker-Plugin darf die
 * Methoden zusätzlich anbieten, der Server prüft sie mit `trackerExtensions`. Vorschlag für die Aufnahme ins SDK: `inbox/2026-12-12-tracker-sdk-erweiterung.md`.
 *
 * Nichts davon wird automatisch benutzt; Ein- und Ausschalten liegt bei den nutzenden Funktionen. Fehlt eine Fähigkeit, ist die Funktion
 * für das Projekt aus (`unsupported`), kein Fehler. Fremdtext (Titel/Text aus Plänen oder Reviews) wird vor dem Anlegen gekürzt und entschärft.
 */

export interface TrackerCapabilities {
  createIssue: boolean;
  subIssues: boolean;
  blockers: boolean;
  issueTypes: boolean;
  nativeStatus: boolean;
}

export const NO_CAPABILITIES: Readonly<TrackerCapabilities> = Object.freeze({ createIssue: false, subIssues: false, blockers: false, issueTypes: false, nativeStatus: false });

export interface CreateIssueInput {
  title: string;
  body: string;
  labels?: readonly string[];
  /** Titel oder Nummer eines Meilensteins */
  milestone?: string;
  /** Name eines Issue Types */
  type?: string;
  /**
   * Maschinenlesbare Markierung (`quine:<art> <schlüssel>=<wert> …`, z. B. `quine:split parent=… index=…`). Sie wird erst nach der Entschärfung
   * als HTML-Kommentar an den Text gehängt (sonst würde `sanitizeText` sie maskieren); ungültige Formen lassen `createIssue` scheitern.
   */
  marker?: string;
}

export interface CreateIssueResult {
  externalId: string;
  url: string;
}

/** Typ oder Status des Trackers (`category` nur bei Status) */
export interface NamedItem {
  name: string;
  category?: string;
}

/** Alle Zusatzmethoden sind optional; ein Plugin bietet an, was es kann. */
export interface TrackerExtensions {
  capabilities?(project: string): Promise<TrackerCapabilities>;
  createIssue?(project: string, input: CreateIssueInput): Promise<CreateIssueResult>;
  addSubIssue?(parentExternalId: string, childExternalId: string): Promise<void>;
  addBlocker?(externalId: string, blockerExternalId: string): Promise<void>;
  listIssueTypes?(project: string): Promise<NamedItem[]>;
  setIssueType?(externalId: string, name: string): Promise<void>;
  /** Aktueller Typ des Tickets (`null` = ohne Typ) */
  getIssueType?(externalId: string): Promise<string | null>;
  listNativeStatuses?(project: string): Promise<NamedItem[]>;
  /** Aktueller Status des Tickets; `undefined`, wenn nicht lesbar */
  getNativeStatus?(externalId: string): Promise<NamedItem | undefined>;
  setNativeStatus?(externalId: string, nameOrCategory: string): Promise<void>;
  /** Titel des Meilensteins eines Tickets (Folge-Tickets erben ihn); `undefined` = keiner. Nur lesend, daher ohne Fähigkeit und Audit. */
  getMilestone?(externalId: string): Promise<string | undefined>;
  /** Sucht ein Ticket des Projekts, dessen Text die Markierung enthält (Schutz vor Doppeltem nach einem Abbruch); `undefined` = keins gefunden. Nur lesend. */
  findIssueByMarker?(project: string, marker: string): Promise<CreateIssueResult | undefined>;
}

const METHODS = ["capabilities", "createIssue", "addSubIssue", "addBlocker", "listIssueTypes", "setIssueType", "getIssueType", "listNativeStatuses", "getNativeStatus", "setNativeStatus", "getMilestone", "findIssueByMarker"] as const;
type MethodName = (typeof METHODS)[number];

/** Type-Guard für eine einzelne Zusatzmethode */
export function hasTrackerMethod<K extends MethodName>(provider: unknown, name: K): provider is Required<Pick<TrackerExtensions, K>> {
  return typeof provider === "object" && provider !== null && typeof (provider as Record<string, unknown>)[name] === "function";
}

/** Die vorhandenen Zusatzmethoden (an den Provider gebunden) oder `undefined`, wenn der Tracker keine anbietet. */
export function trackerExtensions(provider: unknown): TrackerExtensions | undefined {
  const out: Record<string, unknown> = {};
  for (const name of METHODS) {
    if (hasTrackerMethod(provider, name)) out[name] = (provider as Record<string, (...args: unknown[]) => unknown>)[name]?.bind(provider);
  }
  return Object.keys(out).length === 0 ? undefined : (out as TrackerExtensions);
}

// ---------------------------------------------------------------------------
// Fähigkeiten je Projekt, zwischengespeichert
// ---------------------------------------------------------------------------

export const CAPABILITY_TTL_MS = 15 * 60_000;
/** Ein Fehler der Probe (z. B. Limit der API) gilt nur kurz, damit die Funktion nicht 15 Minuten ausfällt. */
export const CAPABILITY_FAILURE_TTL_MS = 60_000;

interface CacheEntry {
  expires: number;
  promise: Promise<TrackerCapabilities>;
  /** Die Probe ist gescheitert (Fähigkeiten gelten dann als nicht vorhanden); erst nach `promise` gesetzt */
  failed: boolean;
}

export interface CapabilityCacheOptions {
  ttlMs?: number;
  now?: () => number;
  log?: Logger;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function readCapabilities(value: unknown): TrackerCapabilities {
  const v = isRecord(value) ? value : {};
  return { createIssue: v["createIssue"] === true, subIssues: v["subIssues"] === true, blockers: v["blockers"] === true, issueTypes: v["issueTypes"] === true, nativeStatus: v["nativeStatus"] === true };
}

/** Zwischenspeicher je Plugin und Projekt; gleichzeitige Fragen teilen eine Anfrage. Fehlt `capabilities()` oder wirft es, ist alles `false`. */
export class CapabilityCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly warned = new Set<string>();
  private readonly ttl: number;
  private readonly now: () => number;

  constructor(private readonly options: CapabilityCacheOptions = {}) {
    this.ttl = options.ttlMs ?? CAPABILITY_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private static key(pluginId: string, project: string): string {
    return `${pluginId}\u0000${project}`;
  }

  get(provider: unknown, pluginId: string, project: string): Promise<TrackerCapabilities> {
    return this.entry(provider, pluginId, project).promise;
  }

  /** Wie `get`, macht aber sichtbar, ob die Probe gescheitert ist (dann ist `value` leer, der Tracker kann die Funktion aber trotzdem haben). */
  async check(provider: unknown, pluginId: string, project: string): Promise<{ value: TrackerCapabilities; failed: boolean }> {
    const entry = this.entry(provider, pluginId, project);
    const value = await entry.promise;
    return { value, failed: entry.failed };
  }

  private entry(provider: unknown, pluginId: string, project: string): CacheEntry {
    const key = CapabilityCache.key(pluginId, project);
    const hit = this.entries.get(key);
    if (hit !== undefined && hit.expires > this.now()) return hit;
    const entry: CacheEntry = { expires: Number.POSITIVE_INFINITY, promise: Promise.resolve(NO_CAPABILITIES), failed: false };
    entry.promise = this.probe(provider, key, pluginId, project).then(({ value, failed }) => {
      entry.failed = failed;
      entry.expires = this.now() + (failed ? Math.min(this.ttl, CAPABILITY_FAILURE_TTL_MS) : this.ttl);
      return value;
    });
    this.entries.set(key, entry);
    return entry;
  }

  private async probe(provider: unknown, key: string, pluginId: string, project: string): Promise<{ value: TrackerCapabilities; failed: boolean }> {
    if (!hasTrackerMethod(provider, "capabilities")) return { value: { ...NO_CAPABILITIES }, failed: false };
    try {
      const value = readCapabilities(await provider.capabilities(project));
      this.warned.delete(key);
      return { value, failed: false };
    } catch (error) {
      if (!this.warned.has(key)) {
        this.warned.add(key);
        this.options.log?.warn("Tracker-Fähigkeiten nicht lesbar, Zusatzfunktionen gelten als nicht vorhanden", { plugin: pluginId, project, error: error instanceof Error ? error.message : String(error) });
      }
      return { value: { ...NO_CAPABILITIES }, failed: true };
    }
  }

  /** Vergisst die Fähigkeiten eines Projekts (oder alle), z. B. nach einer Rechteänderung am Token. */
  invalidate(pluginId?: string, project?: string): void {
    if (pluginId === undefined) {
      this.entries.clear();
      return;
    }
    if (project !== undefined) {
      this.entries.delete(CapabilityCache.key(pluginId, project));
      return;
    }
    for (const key of [...this.entries.keys()]) if (key.startsWith(`${pluginId}\u0000`)) this.entries.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Entschärfung von Fremdtext
// ---------------------------------------------------------------------------

export const MAX_TITLE = 256;
export const MAX_LABELS = 20;
export const MAX_LABEL = 50;
export const MAX_NAME = 100;
export const BODY_TRUNCATED_NOTE = "[gekürzt]";
const ZWSP = String.fromCharCode(0x200b);
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Quine-Marker (`<!-- quine:… -->`) auch dort maskieren, wo `neutralize` Code stehen lässt. */
const MARKER = /<!--(\s*)quine:/gi;
/** Zeilen, die mit `/quine` beginnen (auch eingerückt oder zitiert), sind sonst ein Befehl an Quine. */
const COMMAND = /^([ \t]*(?:>[ \t]*)*)\/(?=quine)/gim;

function defuse(text: string): string {
  return neutralize(text.replace(COMMAND, `$1/${ZWSP}`)).replace(MARKER, `<!${ZWSP}--$1quine:`);
}

/** Einzeilig, ohne Steuerzeichen, gekürzt, entschärft. */
export function sanitizeLine(text: string, max: number = MAX_TITLE): string {
  const line = text.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return defuse(line).slice(0, max).trim();
}

/** Mehrzeiliger Text: auf `MAX_COMMENT` gekürzt (mit Hinweis), dann entschärft. */
export function sanitizeText(text: string, max: number = MAX_COMMENT): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(CONTROL, (c) => (c === "\n" || c === "\t" ? c : ""));
  const cut = clean.length > max - 100;
  const safe = defuse(cut ? clean.slice(0, max - 100) : clean);
  const out = cut ? `${safe}\n\n${BODY_TRUNCATED_NOTE}` : safe;
  return out.length > max ? `${out.slice(0, max - BODY_TRUNCATED_NOTE.length - 2)}\n\n${BODY_TRUNCATED_NOTE}` : out;
}

/** Namen von Labels: einzeilig, gekürzt, ohne Leere und Doppelte; Labels `quine:…` (Entscheidungen und Status) setzt nur Quine selbst. */
export function sanitizeLabels(labels: readonly string[] | undefined, allowed: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const raw of labels ?? []) {
    if (typeof raw !== "string") continue;
    const label = raw.replace(CONTROL, " ").replace(/\s+/g, " ").replace(/[<>]/g, "").replace(/,/g, " ").trim().slice(0, MAX_LABEL).trim();
    if (label === "" || (/^quine:/i.test(label) && !allowed.includes(label)) || out.some((l) => l.toLowerCase() === label.toLowerCase())) continue;
    out.push(label);
    if (out.length >= MAX_LABELS) break;
  }
  return out;
}

/** Name eines Typs, Status oder Meilensteins: einzeilig und gekürzt (der Tracker prüft ihn gegen seine Liste). */
export function sanitizeName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const clean = name.replace(CONTROL, " ").replace(/\s+/g, " ").replace(/[<>]/g, "").trim().slice(0, MAX_NAME).trim();
  return clean === "" ? undefined : clean;
}

/** Form einer Markierung: Art und ein bis vier Paare aus Schlüssel und Wert aus einem engen Zeichensatz */
export const ISSUE_MARKER = /^quine:[a-z][a-z-]{0,29}(?: [a-z]{1,20}=[A-Za-z0-9#:/._-]{1,100}){1,4}$/;

/** Eingabe für `createIssue` entschärfen. Wirft bei leerem Titel oder ungültiger Markierung; die Markierung hängt erst danach am Text. */
export function sanitizeIssueInput(input: CreateIssueInput, allowedLabels: readonly string[] = []): CreateIssueInput {
  const title = sanitizeLine(input.title);
  if (title === "") throw new Error("Der Titel des Tickets ist leer");
  if (input.marker !== undefined && !ISSUE_MARKER.test(input.marker)) throw new Error("Die Markierung des Tickets ist ungültig");
  const labels = sanitizeLabels(input.labels, allowedLabels);
  const milestone = sanitizeName(input.milestone);
  const type = sanitizeName(input.type);
  const body = input.marker === undefined ? sanitizeText(input.body) : `${sanitizeText(input.body, MAX_COMMENT - input.marker.length - 20)}\n\n<!-- ${input.marker} -->`;
  return { title, body, ...(labels.length > 0 ? { labels } : {}), ...(milestone !== undefined ? { milestone } : {}), ...(type !== undefined ? { type } : {}) };
}

// ---------------------------------------------------------------------------
// Auditierte Hülle
// ---------------------------------------------------------------------------

export type ExtensionOutcome<T> = { status: "ok"; value: T } | { status: "unsupported"; reason: string };

export interface AuditedTrackerDeps {
  audit: { record(input: AuditInput): Promise<void> };
  projectId: string;
  actor: AuditActor;
  /** Kennung des Tracker-Plugins (Schlüssel des Zwischenspeichers) */
  pluginId: string;
  /** Labels `quine:…`, die der Aufrufer bewusst setzen darf (genau, nicht als Muster); sonst entfernt `sanitizeLabels` sie */
  allowedLabels?: readonly string[];
  /** Kurzer Zusatz zum Detail jedes Audit-Eintrags (z. B. `freigegeben durch <Name>`); einzeilig und auf 100 Zeichen gekürzt */
  detailNote?: string;
  cache: CapabilityCache;
}

export interface AuditedTracker {
  capabilities(project: string): Promise<TrackerCapabilities>;
  createIssue(project: string, input: CreateIssueInput): Promise<ExtensionOutcome<CreateIssueResult>>;
  addSubIssue(project: string, parentExternalId: string, childExternalId: string): Promise<ExtensionOutcome<void>>;
  addBlocker(project: string, externalId: string, blockerExternalId: string): Promise<ExtensionOutcome<void>>;
  listIssueTypes(project: string): Promise<ExtensionOutcome<NamedItem[]>>;
  setIssueType(project: string, externalId: string, name: string): Promise<ExtensionOutcome<void>>;
  /** Liest den Typ des Tickets (ohne Audit-Eintrag); `null` = ohne Typ */
  getIssueType(project: string, externalId: string): Promise<ExtensionOutcome<string | null>>;
  listNativeStatuses(project: string): Promise<ExtensionOutcome<NamedItem[]>>;
  getNativeStatus(project: string, externalId: string): Promise<ExtensionOutcome<NamedItem | undefined>>;
  setNativeStatus(project: string, externalId: string, nameOrCategory: string): Promise<ExtensionOutcome<void>>;
  /** Sucht ein Ticket mit der Markierung (ohne Audit-Eintrag, nur lesend); die Markierung muss `ISSUE_MARKER` entsprechen */
  findIssueByMarker(project: string, marker: string): Promise<ExtensionOutcome<CreateIssueResult | undefined>>;
}

const unsupported = <T>(reason: string): ExtensionOutcome<T> => ({ status: "unsupported", reason });
const isUnsupportedError = (error: unknown): boolean => error instanceof Error && error.name === "UnsupportedError";

/**
 * Die Zusatzmethoden eines Trackers mit Fähigkeitsprüfung, Entschärfung und Audit-Log (`ticket.create`, `ticket.sub-issue`, `ticket.blocker`,
 * `ticket.set-type`, `ticket.set-status`). Bietet der Tracker die Fähigkeit nicht, kommt `unsupported` zurück (kein Wurf, kein Audit-Eintrag);
 * ein echter Fehler wird mit `result: failed` protokolliert und weitergegeben. Das Detail nennt nur Längen und Anzahl, nie Titel oder Text.
 */
export function auditedTrackerExtensions(provider: unknown, deps: AuditedTrackerDeps): AuditedTracker {
  const ext = trackerExtensions(provider);
  const caps = (project: string): Promise<TrackerCapabilities> => deps.cache.get(provider, deps.pluginId, project);

  async function run<T>(
    project: string,
    capability: keyof TrackerCapabilities,
    method: MethodName,
    audit: { action: string; target: (value?: T) => string; detail: string } | undefined,
    call: (e: TrackerExtensions) => Promise<T>,
  ): Promise<ExtensionOutcome<T>> {
    if (ext === undefined || ext[method] === undefined) return unsupported("Der Tracker bietet diese Funktion nicht an");
    if (!(await caps(project))[capability]) return unsupported("Der Tracker bietet diese Funktion für das Projekt nicht an");
    const note = deps.detailNote === undefined ? "" : `; ${sanitizeLine(deps.detailNote, 100)}`;
    const write = (result: "ok" | "failed", value?: T, status?: number): Promise<void> =>
      audit === undefined
        ? Promise.resolve()
        : deps.audit.record({ actor: deps.actor, action: audit.action, projectId: deps.projectId, target: { type: "ticket", id: audit.target(value) }, result, ...(status !== undefined ? { status } : {}), detail: `${audit.detail}${note}` });
    try {
      const value = await call(ext);
      await write("ok", value);
      return { status: "ok", value };
    } catch (error) {
      if (isUnsupportedError(error)) {
        deps.cache.invalidate(deps.pluginId, project);
        return unsupported("Der Tracker bietet diese Funktion für das Projekt nicht an");
      }
      const status = isRecord(error) && typeof error["status"] === "number" ? error["status"] : undefined;
      await write("failed", undefined, status);
      throw error;
    }
  }

  return {
    capabilities: caps,
    async createIssue(project, input) {
      const safe = sanitizeIssueInput(input, deps.allowedLabels ?? []);
      const detail = `Titel ${safe.title.length} Zeichen, Text ${safe.body.length} Zeichen, ${safe.labels?.length ?? 0} Labels${safe.milestone !== undefined ? ", Meilenstein" : ""}${safe.type !== undefined ? `, Typ ${safe.type}` : ""}`;
      return run(project, "createIssue", "createIssue", { action: "ticket.create", target: (v) => v?.externalId ?? project, detail }, (e) => (e.createIssue as NonNullable<TrackerExtensions["createIssue"]>)(project, safe));
    },
    addSubIssue: (project, parent, child) => run(project, "subIssues", "addSubIssue", { action: "ticket.sub-issue", target: () => parent, detail: `Sub-Issue ${child}` }, (e) => (e.addSubIssue as NonNullable<TrackerExtensions["addSubIssue"]>)(parent, child)),
    addBlocker: (project, id, blocker) => run(project, "blockers", "addBlocker", { action: "ticket.blocker", target: () => id, detail: `Blocker ${blocker}` }, (e) => (e.addBlocker as NonNullable<TrackerExtensions["addBlocker"]>)(id, blocker)),
    findIssueByMarker(project, marker) {
      if (!ISSUE_MARKER.test(marker)) throw new Error("Die Markierung des Tickets ist ungültig");
      return run(project, "createIssue", "findIssueByMarker", undefined, (e) => (e.findIssueByMarker as NonNullable<TrackerExtensions["findIssueByMarker"]>)(project, marker));
    },
    listIssueTypes: (project) => run(project, "issueTypes", "listIssueTypes", undefined, (e) => (e.listIssueTypes as NonNullable<TrackerExtensions["listIssueTypes"]>)(project)),
    setIssueType(project, id, name) {
      const safe = sanitizeName(name) ?? "";
      return run(project, "issueTypes", "setIssueType", { action: "ticket.set-type", target: () => id, detail: `Typ ${safe}` }, (e) => (e.setIssueType as NonNullable<TrackerExtensions["setIssueType"]>)(id, safe));
    },
    getIssueType: (project, id) => run(project, "issueTypes", "getIssueType", undefined, (e) => (e.getIssueType as NonNullable<TrackerExtensions["getIssueType"]>)(id)),
    listNativeStatuses: (project) => run(project, "nativeStatus", "listNativeStatuses", undefined, (e) => (e.listNativeStatuses as NonNullable<TrackerExtensions["listNativeStatuses"]>)(project)),
    getNativeStatus: (project, id) => run(project, "nativeStatus", "getNativeStatus", undefined, (e) => (e.getNativeStatus as NonNullable<TrackerExtensions["getNativeStatus"]>)(id)),
    setNativeStatus(project, id, nameOrCategory) {
      const safe = sanitizeName(nameOrCategory) ?? "";
      return run(project, "nativeStatus", "setNativeStatus", { action: "ticket.set-status", target: () => id, detail: `Status ${safe}` }, (e) => (e.setNativeStatus as NonNullable<TrackerExtensions["setNativeStatus"]>)(id, safe));
    },
  };
}
