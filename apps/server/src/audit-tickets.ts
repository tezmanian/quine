import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import { fenceFor } from "./ci-hold.js";
import { severityRank, type Finding, type Severity } from "./audit-parsers.js";
import type { AuditedTracker } from "./tracker-extensions.js";

/**
 * Tickets aus Audit-Befunden (Entscheidung 0047, Baustein B).
 *
 * - Je Befund ein Ticket (`grouping = finding`) oder ein Sammelticket je Lauf (`run`). Welche Tickets Quine für welchen Befund hat, steht je
 *   Projekt in `<dataDir>/projects/<id>/automation-findings.json` (Befundschlüssel → Ticket). Es zählt nur, was unser eigener Anlegeaufruf
 *   zurückgab oder was `findIssueByMarker` (nur Tickets des eigenen Kontos) nach einem unterbrochenen Anlegen fand; ein Marker im Text eines
 *   fremden Tickets beweist nichts.
 * - Anlegen ist idempotent: Vor dem Aufruf wird „anlegen gestartet“ gespeichert; eine Wiederholung sucht zuerst über den Marker.
 * - Ein bekanntes offenes Ticket wird nicht neu angelegt; ändern sich Version, Pfad oder Schweregrad, bekommt es einen Kommentar. Fehlt ein
 *   Befund in einem erfolgreichen Lauf, bekommt sein Ticket einen Kommentar „nicht mehr gefunden“ (einmal; Schließen bleibt beim Menschen).
 * - Meldet der Tracker ein Ticket als erledigt und der Befund besteht weiter, entsteht ein neues Ticket (Zähler `n` im Marker).
 * - Fremder Text steht nur in einem Block mit Zaun (`fenceFor`), nie außerhalb und nie in einem Prompt.
 * - Fehler beim Anlegen gehen an den Aufrufer (Auslöser bleibt stehen); Fehler bei Kommentaren sind nicht fatal und stehen als Vermerk im Lauf.
 */

export const GROUPINGS = ["finding", "run"] as const;
export type Grouping = (typeof GROUPINGS)[number];

/** Obergrenze der Befunde im Sammelticket */
export const MAX_GROUP_FINDINGS = 50;
/** Obergrenze der Zuordnungen je Automatisierung (älteste „nicht mehr gefundene“ fallen zuerst weg) */
export const MAX_TRACKED = 1000;
/** Obergrenze der Befunde in einem Kommentar „nicht mehr gefunden“ */
const MAX_GONE_LISTED = 20;

export interface AuditTicketSettings {
  /** Tickets anlegen (Standard aus: der Lauf protokolliert nur die Befunde) */
  createTickets: boolean;
  minSeverity: Severity;
  maxNewTickets: number;
  grouping: Grouping;
  labels: string[];
  milestone: string;
  /** Label des Projekts für die Ticket-Annahme (`quine`) an den erzeugten Tickets (Standard aus) */
  quineLabel: boolean;
}

export const DEFAULT_TICKET_SETTINGS: Readonly<AuditTicketSettings> = Object.freeze({ createTickets: false, minSeverity: "high", maxNewTickets: 5, grouping: "finding", labels: [], milestone: "", quineLabel: false });

export interface TicketResult {
  created: number;
  updated: number;
  resolved: number;
  /** Befunde über der Obergrenze (kein Ticket in diesem Lauf) */
  overCap: number;
  /** Befunde unter dem Mindest-Schweregrad */
  belowMin: number;
  /** Feste Vermerke für das Lauf-Protokoll (kein fremder Text) */
  notes: string[];
}

export const EMPTY_TICKET_RESULT: Readonly<TicketResult> = Object.freeze({ created: 0, updated: 0, resolved: 0, overCap: 0, belowMin: 0, notes: [] });

/** Der Tracker eines Projekts für diese Aktionen; `undefined`, wenn das Projekt keinen (ladbaren) hat */
export interface TicketTarget {
  tracker: AuditedTracker;
  /** Projekt im Tracker (`owner/repo`) */
  project: string;
  /** Label der Ticket-Annahme des Projekts (`quine`) */
  intakeLabel: string;
  comment(externalId: string, body: string): Promise<void>;
}

// ---- Zuordnung Befund → Ticket -------------------------------------------------------------------------------------------

const entrySchema = z.object({
  /** Befund (lesbar; der Schlüssel in der Datei ist ein Hash) */
  adv: z.string(),
  pkg: z.string(),
  /** Zähler des Tickets für diesen Befund (steigt, wenn ein Mensch das Ticket schloss und der Befund bleibt) */
  n: z.number().int(),
  externalId: z.string().optional(),
  url: z.string().optional(),
  /** „Anlegen gestartet“: ein Abbruch danach löst bei der Wiederholung zuerst die Suche über den Marker aus */
  creating: z.boolean().optional(),
  open: z.boolean(),
  /** Das Ticket gehört zu einem Sammelticket */
  group: z.boolean().optional(),
  /** Hash von Version, Pfad, behobener Version und Schweregrad: ändert er sich, gibt es einen Kommentar */
  hash: z.string().optional(),
  lastRunId: z.string().optional(),
  /** Kommentar „nicht mehr gefunden“ ist gesetzt (bis der Befund wieder auftaucht) */
  goneNoted: z.boolean().optional(),
});
export type TrackedFinding = z.infer<typeof entrySchema>;
const fileSchema = z.object({ version: z.literal(1), automations: z.record(z.object({ entries: z.record(entrySchema) })) });
type FindingsFile = z.infer<typeof fileSchema>;

/** Atomar geschrieben (Datei + rename), nacheinander über eine Promise-Kette; kaputte Datei = leer (mit Warnung) */
export class FindingStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; log: Logger }) {}

  private file(projectId: Id): string {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error("Ungültige Projekt-ID");
    return join(this.deps.dataDir, "projects", projectId, "automation-findings.json");
  }

  private async read(projectId: Id): Promise<FindingsFile> {
    const file = this.file(projectId);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("automation-findings.json konnte nicht gelesen werden; es gilt: leer");
      return { version: 1, automations: {} };
    }
    try {
      const parsed = fileSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      /* unten */
    }
    this.deps.log.warn("automation-findings.json ist beschädigt und wird ignoriert; es gilt: leer");
    return { version: 1, automations: {} };
  }

  /** Ändert die Einträge einer Automatisierung unter der Schreibkette; `fn` ändert die Karte (sie wird danach geschrieben) */
  update<T>(projectId: Id, automationId: Id, fn: (entries: Record<string, TrackedFinding>) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const data = await this.read(projectId);
      const own = data.automations[automationId] ?? { entries: {} };
      const result = fn(own.entries);
      const keys = Object.keys(own.entries);
      if (keys.length > MAX_TRACKED) {
        // Zuerst fallen erledigte oder „nicht mehr gefundene“ Zuordnungen weg, nie ein offenes Ticket mit laufendem Anlegen
        for (const key of keys) {
          if (Object.keys(own.entries).length <= MAX_TRACKED) break;
          const e = own.entries[key] as TrackedFinding;
          if (!e.creating && (!e.open || e.goneNoted)) delete own.entries[key];
        }
      }
      data.automations[automationId] = own;
      const file = this.file(projectId);
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
      await rename(tmp, file);
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async entries(projectId: Id, automationId: Id): Promise<Record<string, TrackedFinding>> {
    await this.chain;
    return structuredClone((await this.read(projectId)).automations[automationId]?.entries ?? {});
  }

  /** Eine gelöschte Automatisierung lässt ihre Zuordnung nicht zurück */
  async forget(projectId: Id, automationId: Id): Promise<void> {
    const run = this.chain.then(async () => {
      const data = await this.read(projectId);
      if (!(automationId in data.automations)) return;
      delete data.automations[automationId];
      const file = this.file(projectId);
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
      await rename(tmp, file);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

// ---- Labels der Einstellung -------------------------------------------------------------------------------------------------

export const MAX_LABELS = 20;
export const MAX_LABEL_LENGTH = 50;

/** Kommagetrennte Labels: ohne Leere und Doppelte (Groß-/Kleinschreibung egal) */
export function parseLabelList(value: string): string[] {
  const out: string[] = [];
  for (const part of value.split(",")) {
    const label = part.trim();
    if (label !== "" && !out.some((l) => l.toLowerCase() === label.toLowerCase())) out.push(label);
  }
  return out;
}

/** Prüfung der Einstellung `automations.audit.labels`: Grund der Ablehnung oder `null`. Labels `quine:…` setzt nur Quine selbst. */
export function validateLabelList(value: string): string | null {
  const labels = parseLabelList(value);
  if (labels.length > MAX_LABELS) return `höchstens ${MAX_LABELS} Labels`;
  for (const label of labels) {
    if (label.length > MAX_LABEL_LENGTH) return `ein Label ist länger als ${MAX_LABEL_LENGTH} Zeichen`;
    if (/[\p{Cc}\p{Cf}<>]/u.test(label)) return "ein Label enthält Steuerzeichen oder spitze Klammern";
    if (/^quine:/i.test(label)) return "Labels mit dem Anfang quine: setzt nur Quine selbst";
  }
  return null;
}

// ---- Schlüssel, Marker, Texte ------------------------------------------------------------------------------------------

const sha = (text: string, length: number): string => createHash("sha256").update(text).digest("hex").slice(0, length);

/** Befundschlüssel: Advisory-ID und Paket (gleiche Meldung zum gleichen Paket = ein Befund) */
export const findingKey = (f: Pick<Finding, "advisoryId" | "package">): string => `f:${sha(`${f.advisoryId}\n${f.package}`, 24)}`;

const contentHash = (f: Finding): string => sha(JSON.stringify([f.version, f.path ?? "", f.fixedVersion ?? "", f.severity]), 16);

const MARKER_VALUE = /^[A-Za-z0-9#:/._-]{1,100}$/;
/** Wert für den Marker: bleibt er im engen Zeichensatz, steht er lesbar da, sonst als Hash (`h:…`) */
export const markerValue = (text: string, max = 60): string => (text.length <= max && MARKER_VALUE.test(text) ? text : `h:${sha(text, 16)}`);

/** `quine:audit auto=<id> adv=<kurz> pkg=<kurz> n=<Nummer>` (passt zu `ISSUE_MARKER`) */
export const auditMarker = (automationId: string, adv: string, pkg: string, n: number): string => `quine:audit auto=${markerValue(automationId, 100)} adv=${markerValue(adv)} pkg=${markerValue(pkg)} n=${n}`;

const SEVERITY_DE: Record<Severity, string> = { low: "niedrig", moderate: "mittel", high: "hoch", critical: "kritisch" };

const COLLECTIVE_KEY = "@collective";

function detailLines(f: Finding): string[] {
  return [
    `Paket: ${f.package}`,
    `Betroffene Version: ${f.version === "" ? "unbekannt" : f.version}`,
    `Schweregrad: ${f.severity}${f.note !== undefined ? ` (${f.note})` : ""}`,
    `Advisory: ${f.advisoryId}`,
    ...(f.fixedVersion !== undefined ? [`Behoben in: ${f.fixedVersion}`] : []),
    ...(f.path !== undefined ? [`Pfad: ${f.path}`] : []),
    ...(f.title !== undefined ? [`Titel: ${f.title}`] : []),
  ];
}

const mayBeClipped = (list: readonly Finding[]): boolean => list.some((f) => [f.package, f.version, f.advisoryId, f.title ?? "", f.path ?? "", f.fixedVersion ?? ""].some((v) => v.endsWith("…")));

/** Ein Block mit Zaun, dessen Länge Backticks im Text berücksichtigt */
function fenced(lines: readonly string[]): string {
  const body = lines.join("\n");
  const fence = fenceFor(body);
  return `${fence}text\n${body}\n${fence}`;
}

const CLIP_NOTE = "Hinweis: Einzelne Felder sind gekürzt.";
const FOREIGN_NOTE = "Der folgende Text stammt aus der Ausgabe des Audit-Werkzeugs, nicht von Quine:";

export function ticketTitle(f: Finding): string {
  return `${f.package}: ${f.advisoryId} (${f.severity})`;
}

export function ticketBody(f: Finding, automationName: string, runId: string): string {
  return [
    `Quine hat im Lauf der Automatisierung „${automationName.replace(/[`<>]/g, "'")}“ eine Sicherheitsmeldung gefunden (Lauf ${runId}).`,
    "",
    FOREIGN_NOTE,
    "",
    fenced(detailLines(f)),
    ...(mayBeClipped([f]) ? ["", CLIP_NOTE] : []),
    "",
    "Quine ändert dazu nichts am Code. Ein Update läuft über den normalen Weg mit Plan und Freigabe; Schließen ist Sache des Menschen.",
  ].join("\n");
}

function collectiveBody(list: readonly Finding[], automationName: string, runId: string, overCap: number): string {
  const lines = list.flatMap((f, i) => [...(i > 0 ? [""] : []), ...detailLines(f)]);
  return [
    `Quine hat im Lauf der Automatisierung „${automationName.replace(/[`<>]/g, "'")}“ ${list.length} neue Sicherheitsmeldungen gefunden (Lauf ${runId}).`,
    "",
    FOREIGN_NOTE,
    "",
    fenced(lines),
    ...(mayBeClipped(list) ? ["", CLIP_NOTE] : []),
    ...(overCap > 0 ? ["", `Weitere ${overCap} Meldungen stehen im Lauf-Protokoll und kommen mit dem nächsten Lauf.`] : []),
    "",
    "Quine ändert dazu nichts am Code. Ein Update läuft über den normalen Weg mit Plan und Freigabe; Schließen ist Sache des Menschen.",
  ].join("\n");
}

const sortFindings = (list: readonly Finding[]): Finding[] => [...list].sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || a.package.localeCompare(b.package) || a.advisoryId.localeCompare(b.advisoryId));

// ---- Aktionen ------------------------------------------------------------------------------------------------------------

export interface AuditTicketsDeps {
  store: FindingStore;
  /** Tracker des Projekts oder `undefined` (kein Tracker, Plugin nicht geladen, Repo-URL nicht lesbar) */
  target: (projectId: Id) => Promise<TicketTarget | undefined>;
  log: Logger;
}

export interface ApplyInput {
  projectId: Id;
  automation: { id: Id; name: string };
  runId: Id;
  /** Alle Befunde des Laufs (nach Parser) */
  findings: readonly Finding[];
  /** Der Parser hat Befunde über seiner Obergrenze verworfen: Dann fehlende Befunde sind kein Beleg für „behoben“ */
  dropped: number;
  settings: AuditTicketSettings;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class AuditTickets {
  constructor(private readonly deps: AuditTicketsDeps) {}

  forget(projectId: Id, automationId: Id): Promise<void> {
    return this.deps.store.forget(projectId, automationId);
  }

  /**
   * Wirkt für einen erfolgreichen Lauf. Wirft, wenn das Anlegen eines Tickets scheitert (die bis dahin angelegten Tickets bleiben zugeordnet);
   * Kommentare, die scheitern, sind nicht fatal und stehen als Vermerk im Ergebnis.
   */
  async apply(input: ApplyInput): Promise<TicketResult> {
    const { settings, projectId, automation, runId } = input;
    const result: TicketResult = { created: 0, updated: 0, resolved: 0, overCap: 0, belowMin: 0, notes: [] };
    const above = input.findings.filter((f) => severityRank(f.severity) >= severityRank(settings.minSeverity));
    result.belowMin = input.findings.length - above.length;
    if (!settings.createTickets) {
      result.notes.push("Tickets sind aus (automations.audit.createTickets); die Befunde stehen nur im Lauf-Protokoll");
      return result;
    }
    const target = await this.deps.target(projectId);
    if (!target) {
      result.notes.push("Kein Tracker für das Projekt; die Befunde stehen nur im Lauf-Protokoll");
      return result;
    }
    const caps = await target.tracker.capabilities(target.project);
    if (!caps.createIssue) {
      result.notes.push("Der Tracker bietet das Anlegen von Tickets nicht an; die Befunde stehen nur im Lauf-Protokoll");
      return result;
    }

    const { store } = this.deps;
    const entries = await store.entries(projectId, automation.id);
    const present = new Map(input.findings.map((f) => [findingKey(f), f]));

    // Offen oder von einem Menschen erledigt? Ohne Auskunft des Trackers gilt ein Ticket als offen.
    const doneCache = new Map<string, boolean>();
    const isDone = async (externalId: string): Promise<boolean> => {
      const hit = doneCache.get(externalId);
      if (hit !== undefined) return hit;
      let done = false;
      try {
        const status = await target.tracker.getNativeStatus(target.project, externalId);
        done = status.status === "ok" && /^(done|closed|resolved)$/i.test(status.value?.category ?? "");
      } catch (error) {
        this.deps.log.warn("Status eines Audit-Tickets nicht lesbar, es gilt als offen", { message: errorText(error) });
      }
      doneCache.set(externalId, done);
      return done;
    };

    const closed: string[] = [];
    const known: { key: string; finding: Finding }[] = [];
    const fresh: { key: string; finding: Finding }[] = [];
    for (const f of sortFindings(above)) {
      const key = findingKey(f);
      const entry = entries[key];
      if (entry?.externalId !== undefined && entry.open && !(await isDone(entry.externalId))) known.push({ key, finding: f });
      else {
        if (entry?.externalId !== undefined && entry.open) closed.push(key);
        fresh.push({ key, finding: f });
      }
    }
    if (closed.length > 0) {
      await store.update(projectId, automation.id, (map) => {
        for (const key of closed) if (map[key]) (map[key] as TrackedFinding).open = false;
      });
    }

    const labels = [...settings.labels, ...(settings.quineLabel ? [target.intakeLabel] : [])];
    const common = { labels, ...(settings.milestone !== "" ? { milestone: settings.milestone } : {}) };

    // 1. Bekannte offene Tickets aktualisieren (Kommentar nur bei geänderten Angaben)
    await store.update(projectId, automation.id, (map) => {
      for (const { key } of known) {
        const e = map[key] as TrackedFinding;
        e.lastRunId = runId;
        e.goneNoted = false;
      }
    });
    for (const { key, finding } of known) {
      const entry = entries[key] as TrackedFinding;
      const hash = contentHash(finding);
      if (entry.hash === hash) continue;
      if (entry.group !== true && entry.externalId !== undefined) {
        try {
          await target.comment(
            entry.externalId,
            [`Aktualisierung aus Lauf ${runId}.`, "", FOREIGN_NOTE, "", fenced(detailLines(finding)), ...(mayBeClipped([finding]) ? ["", CLIP_NOTE] : []), "", `<!-- quine:audit-update run=${markerValue(runId, 100)} -->`].join("\n"),
          );
          result.updated++;
        } catch (error) {
          result.notes.push("Ein Kommentar zur Aktualisierung konnte nicht gesetzt werden");
          this.deps.log.warn("Audit-Ticket: Kommentar zur Aktualisierung fehlgeschlagen", { message: errorText(error) });
          continue; // der Hash bleibt alt: der nächste Lauf versucht es noch einmal
        }
      }
      await store.update(projectId, automation.id, (map) => {
        const e = map[key];
        if (e) e.hash = hash;
      });
    }

    // 2. Neue Tickets (oder erneut, wenn ein Mensch das alte schloss und der Befund besteht)
    let firstCreated: string | undefined;
    if (settings.grouping === "finding") {
      const batch = fresh.slice(0, Math.max(1, settings.maxNewTickets));
      result.overCap = fresh.length - batch.length;
      for (const { key, finding } of batch) {
        const ticket = await this.openTicket(target, projectId, automation.id, key, finding.advisoryId, finding.package, {
          title: ticketTitle(finding),
          body: ticketBody(finding, automation.name, runId),
          ...common,
        });
        await store.update(projectId, automation.id, (map) => {
          const e = map[key] as TrackedFinding;
          e.hash = contentHash(finding);
          e.lastRunId = runId;
          e.goneNoted = false;
          delete e.group;
        });
        result.created++;
        firstCreated ??= ticket.externalId;
      }
    } else if (fresh.length > 0) {
      const batch = fresh.slice(0, MAX_GROUP_FINDINGS);
      result.overCap = fresh.length - batch.length;
      const list = batch.map((b) => b.finding);
      const top = list[0] as Finding;
      const ticket = await this.openTicket(target, projectId, automation.id, COLLECTIVE_KEY, "run", "collective", {
        title: `Sicherheitsmeldungen: ${list.length} neue (höchster Schweregrad ${top.severity})`,
        body: collectiveBody(list, automation.name, runId, result.overCap),
        ...common,
      });
      await store.update(projectId, automation.id, (map) => {
        for (const { key, finding } of batch) {
          map[key] = { adv: finding.advisoryId, pkg: finding.package, n: (map[key]?.n ?? 0) + 1, externalId: ticket.externalId, url: ticket.url, open: true, group: true, hash: contentHash(finding), lastRunId: runId };
        }
      });
      result.created++;
      firstCreated = ticket.externalId;
    }

    // 3. Hinweis auf die Obergrenze: höchstens ein Kommentar je Lauf, am ersten angelegten Ticket des Laufs
    if (result.overCap > 0 && settings.grouping === "finding" && firstCreated !== undefined) {
      try {
        await target.comment(firstCreated, [`Obergrenze erreicht: In Lauf ${runId} wurden höchstens ${settings.maxNewTickets} neue Tickets angelegt, weitere ${result.overCap} Befunde stehen im Lauf-Protokoll.`, "Sie bekommen mit den nächsten Läufen ein Ticket, solange sie bestehen.", "", `<!-- quine:audit-cap run=${markerValue(runId, 100)} -->`].join("\n"));
      } catch (error) {
        result.notes.push("Der Hinweis auf die Obergrenze konnte nicht als Kommentar gesetzt werden");
        this.deps.log.warn("Audit-Ticket: Hinweis auf die Obergrenze fehlgeschlagen", { message: errorText(error) });
      }
    }
    if (result.overCap > 0) result.notes.push(`${result.overCap} Befunde über der Obergrenze: kein Ticket in diesem Lauf`);

    // 4. Nicht mehr gefunden: nur bei vollständiger Liste; ein Kommentar je Ticket, nie wiederholt
    if (input.dropped > 0) {
      result.notes.push("Die Befundliste war über der Obergrenze des Parsers; es gibt keine Kommentare „nicht mehr gefunden“");
      return result;
    }
    const after = await store.entries(projectId, automation.id);
    const gone = Object.entries(after).filter(([key, e]) => key !== COLLECTIVE_KEY && !present.has(key) && e.open && e.externalId !== undefined && e.creating !== true && e.goneNoted !== true);
    const byTicket = new Map<string, { keys: string[]; entries: TrackedFinding[] }>();
    for (const [key, e] of gone) {
      const id = e.externalId as string;
      const slot = byTicket.get(id) ?? { keys: [], entries: [] };
      slot.keys.push(key);
      slot.entries.push(e);
      byTicket.set(id, slot);
    }
    for (const [externalId, slot] of byTicket) {
      if (await isDone(externalId)) {
        await store.update(projectId, automation.id, (map) => {
          for (const key of slot.keys) if (map[key]) (map[key] as TrackedFinding).open = false;
        });
        continue;
      }
      const lines = slot.entries.slice(0, MAX_GONE_LISTED).map((e) => `${e.pkg}: ${e.adv}`);
      const more = slot.entries.length > MAX_GONE_LISTED ? `… und ${slot.entries.length - MAX_GONE_LISTED} weitere` : undefined;
      // Zuerst merken, dann kommentieren: ein Abbruch dazwischen verliert höchstens den Kommentar, setzt nie zwei (Marker `quine:audit-fixed`)
      await store.update(projectId, automation.id, (map) => {
        for (const key of slot.keys) if (map[key]) (map[key] as TrackedFinding).goneNoted = true;
      });
      try {
        await target.comment(
          externalId,
          [`Nicht mehr gefunden in Lauf ${runId}. Das Ticket bleibt offen; bitte prüfen und selbst schließen.`, "", FOREIGN_NOTE, "", fenced([...lines, ...(more ? [more] : [])]), "", `<!-- quine:audit-fixed run=${markerValue(runId, 100)} -->`].join("\n"),
        );
        result.resolved += slot.keys.length;
      } catch (error) {
        await store.update(projectId, automation.id, (map) => {
          for (const key of slot.keys) if (map[key]) delete (map[key] as TrackedFinding).goneNoted;
        });
        result.notes.push("Ein Kommentar „nicht mehr gefunden“ konnte nicht gesetzt werden");
        this.deps.log.warn("Audit-Ticket: Kommentar „nicht mehr gefunden“ fehlgeschlagen", { message: errorText(error) });
      }
    }
    return result;
  }

  /**
   * Legt ein Ticket an und ordnet es dem Schlüssel zu. Vor dem Aufruf steht „anlegen gestartet“ in der Datei: Nach einem Abbruch sucht die
   * Wiederholung zuerst über den Marker (nur Tickets des eigenen Kontos) und legt nichts doppelt an. Wirft bei einem Fehler des Trackers.
   */
  private async openTicket(
    target: TicketTarget,
    projectId: Id,
    automationId: Id,
    key: string,
    adv: string,
    pkg: string,
    input: { title: string; body: string; labels: string[]; milestone?: string },
  ): Promise<{ externalId: string; url: string }> {
    const { store } = this.deps;
    const before = (await store.entries(projectId, automationId))[key];
    const retry = before?.creating === true;
    const n = retry ? before.n : (before?.n ?? 0) + 1;
    const marker = auditMarker(automationId, adv, pkg, n);
    await store.update(projectId, automationId, (map) => {
      const own = map[key];
      const { externalId: _e, url: _u, goneNoted: _g, group: _gr, hash: _h, ...rest } = own ?? { adv, pkg, n, open: false };
      map[key] = { ...rest, adv, pkg, n, creating: true, open: false };
    });
    let found: { externalId: string; url: string } | undefined;
    if (retry) {
      const search = await target.tracker.findIssueByMarker(target.project, marker);
      if (search.status === "ok") found = search.value;
    }
    if (found === undefined) {
      const created = await target.tracker.createIssue(target.project, { ...input, marker });
      if (created.status === "unsupported") throw new Error(created.reason);
      found = created.value;
    }
    const ticket = found;
    await store.update(projectId, automationId, (map) => {
      const own = map[key] as TrackedFinding;
      delete own.creating;
      own.externalId = ticket.externalId;
      own.url = ticket.url;
      own.open = true;
    });
    return ticket;
  }
}
