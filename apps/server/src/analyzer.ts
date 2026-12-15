import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { AnalyzerProvider, Id, Logger, Project, StorageProvider, Task } from "@quine/plugin-sdk";
import type { PluginHost } from "@quine/core";
import { SYSTEM_AUDIT_ACTOR, type AuditLog } from "./audit-log.js";
import { sanitizeLine, sanitizeText } from "./clarifications.js";
import { ApiError, notFound } from "./errors.js";
import type { EvidenceStore } from "./evidence-store.js";
import { uuidv7 } from "./ids.js";
import type { NewTask } from "./task-service.js";

/**
 * Analyzer-Lauf mit Vorschlagsliste (Entscheidung 0043, Baustein C). Nur Modus `clean-room` (Beschreibungen und Verhalten, keine
 * Code-Ausschnitte); der Modus `deep` ist bewusst nicht gebaut, bis die Lizenzfrage geklärt ist.
 *
 * - Der Lauf startet nur von Hand (`start`), nie periodisch und nie aus einer Aufgabe. Er hängt an der System-Aufgabe des Projekts
 *   (wie der Lernlauf) und ist nur lesend; der Worker meldet `analysis.json` roh, der Server prüft, entschärft und schwärzt.
 * - Nachweise gehen durch den `EvidenceStore` (nur Art `note`), Vorschläge in `<dataDir>/projects/<id>/proposals.json`.
 * - Aus einem Vorschlag wird nur durch `confirm` (ein Mensch) eine Aufgabe; `complete` legt nie eine Aufgabe an.
 * - Audit: Start, Bestätigen und Verwerfen protokolliert die Audit-Schicht der API (Art und ID, nie Inhalt); Ergebnis und Scheitern des Laufs hier.
 */

export const ANALYZER_MODE = "clean-room" as const;
export type AnalyzerMode = typeof ANALYZER_MODE;

/** Ein offener Wunsch gilt höchstens so lange (ein verschwundener Job blockiert dann nicht für immer) */
export const PENDING_MAX_AGE_MS = 6 * 3_600_000;

const MAX_TITLE = 200;
const MAX_BODY = 4000;
const MAX_CLAIM = 500;
const MAX_FIELD = 300;
const MAX_NOTE = 2000;
export const MAX_EVIDENCE_PER_RUN = 50;
const MAX_PROPOSAL_EVIDENCE = 10;
const MAX_STORED_PROPOSALS = 500;

// ---- Ergebnis des Agents (`analysis.json`) -----------------------------------------------------------------------

/** Ein Nachweis des Agents: nur Beschreibungen (clean-room). `key` benennt ihn innerhalb der Datei, damit Vorschläge ihn zitieren können. */
const evidenceItemSchema = z
  .object({
    key: z.string().trim().min(1).max(40),
    kind: z.string().optional(),
    claim: z.string().trim().min(1),
    confidence: z.number().min(0).max(1).default(0.5),
    coverage: z.string().default(""),
    limits: z.string().default(""),
    text: z.string().default(""),
  })
  .strict();

const proposalItemSchema = z
  .object({
    title: z.string().trim().min(1),
    body: z.string().default(""),
    priority: z.number().int().min(0).max(9).default(5),
    evidence: z.array(z.string()).max(MAX_PROPOSAL_EVIDENCE).default([]),
  })
  .strict();

/** Grobe Form der Datei; jedes Element wird einzeln geprüft, damit ein schlechtes nicht alle anderen verwirft */
const analysisShape = z.object({ evidence: z.array(z.unknown()).max(MAX_EVIDENCE_PER_RUN * 2).default([]), proposals: z.array(z.unknown()).max(200).default([]), notice: z.string().optional() });

export interface CheckedAnalysis {
  evidence: { key: string; claim: string; confidence: number; coverage: string; limits: string; text: string }[];
  proposals: { title: string; body: string; priority: number; evidenceKeys: string[] }[];
  /** Anzahl der verworfenen Elemente und Gründe (nur Arten, nie Inhalt) */
  rejected: { count: number; reasons: string[] };
  notice?: string;
}

/**
 * Prüft das rohe Ergebnis des Agents (fremder Text, nur als Daten): Schema je Element, Art `snippet`/`screenshot` und alles außer `note`
 * wird abgelehnt (clean-room), Texte werden entschärft und gekürzt, Zitate müssen auf Nachweise der Datei zeigen, höchstens `maxProposals`
 * Vorschläge. Schwärzung von Secrets übernimmt `redact`.
 */
export function checkAnalysis(raw: unknown, opts: { maxProposals: number; redact: (text: string) => string }): CheckedAnalysis {
  const reasons = new Set<string>();
  let count = 0;
  const reject = (reason: string): void => {
    count += 1;
    reasons.add(reason);
  };
  const clean = (text: string, max: number): string => sanitizeText(opts.redact(text), max);
  const line = (text: string, max: number): string => sanitizeLine(opts.redact(text), max);
  const shape = analysisShape.safeParse(raw);
  if (!shape.success) {
    return { evidence: [], proposals: [], rejected: { count: 1, reasons: ["Die Datei hat nicht die erwartete Form"] } };
  }
  const evidence: CheckedAnalysis["evidence"] = [];
  const keys = new Set<string>();
  for (const item of shape.data.evidence) {
    const kind = typeof item === "object" && item !== null ? (item as { kind?: unknown }).kind : undefined;
    if (kind === "snippet" || kind === "screenshot") {
      reject("clean-room: Ausschnitte und Screenshots sind nicht erlaubt");
      continue;
    }
    if (kind !== undefined && kind !== "note") {
      reject("Nachweis-Art nicht erlaubt (nur Beschreibungen)");
      continue;
    }
    const parsed = evidenceItemSchema.safeParse(item);
    if (!parsed.success) {
      reject("Nachweis ungültig");
      continue;
    }
    if (keys.has(parsed.data.key)) {
      reject("Nachweis-Schlüssel doppelt");
      continue;
    }
    if (evidence.length >= MAX_EVIDENCE_PER_RUN) {
      reject("zu viele Nachweise");
      continue;
    }
    const claim = line(parsed.data.claim, MAX_CLAIM);
    if (claim === "") {
      reject("Nachweis ungültig");
      continue;
    }
    keys.add(parsed.data.key);
    const text = clean(parsed.data.text, MAX_NOTE);
    evidence.push({
      key: parsed.data.key,
      claim,
      confidence: parsed.data.confidence,
      coverage: line(parsed.data.coverage, MAX_FIELD),
      limits: line(parsed.data.limits, MAX_FIELD),
      // die Notiz braucht Text: ohne ihn gilt die Aussage
      text: text === "" ? claim : text,
    });
  }
  const proposals: CheckedAnalysis["proposals"] = [];
  for (const item of shape.data.proposals) {
    const parsed = proposalItemSchema.safeParse(item);
    if (!parsed.success) {
      reject("Vorschlag ungültig");
      continue;
    }
    if (proposals.length >= opts.maxProposals) {
      reject("mehr Vorschläge als erlaubt");
      continue;
    }
    const title = line(parsed.data.title, MAX_TITLE);
    if (title === "") {
      reject("Vorschlag ungültig");
      continue;
    }
    const cited = [...new Set(parsed.data.evidence)];
    if (cited.some((k) => !keys.has(k))) {
      reject("Vorschlag zitiert einen unbekannten Nachweis");
      continue;
    }
    proposals.push({ title, body: clean(parsed.data.body, MAX_BODY), priority: parsed.data.priority, evidenceKeys: cited });
  }
  const notice = shape.data.notice === undefined ? "" : line(shape.data.notice, 300);
  return { evidence, proposals, rejected: { count, reasons: [...reasons] }, ...(notice === "" ? {} : { notice }) };
}

// ---- Vorschlags-Speicher -----------------------------------------------------------------------------------------

export const PROPOSAL_STATUSES = ["proposed", "confirmed", "dismissed"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export interface Proposal {
  id: Id;
  runId: Id;
  title: string;
  body: string;
  priority: number;
  /** Volle IDs der Nachweise im Evidence-Store */
  evidenceIds: Id[];
  status: ProposalStatus;
  /** Nur bei `confirmed`: die angelegte Aufgabe */
  taskId?: Id;
  createdAt: string;
  decidedAt?: string;
  /** Wer bestätigt oder verworfen hat (Benutzer-ID) */
  decidedBy?: string;
}

/** Wunsch nach einem Lauf, solange er nicht abgeschlossen ist */
export interface PendingRun {
  at: string;
  by: string;
  /** Der Job ist vergeben (Scheduler vergibt nicht noch einmal) */
  claimed?: boolean;
}

const proposalSchema = z.object({
  id: z.string(),
  runId: z.string(),
  title: z.string(),
  body: z.string(),
  priority: z.number(),
  evidenceIds: z.array(z.string()),
  status: z.enum(PROPOSAL_STATUSES),
  taskId: z.string().optional(),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
  decidedBy: z.string().optional(),
});
const fileSchema = z.object({
  version: z.literal(1),
  pending: z.object({ at: z.string(), by: z.string(), claimed: z.boolean().optional() }).optional(),
  proposals: z.array(proposalSchema),
});
interface FileState {
  pending?: PendingRun;
  proposals: Proposal[];
}

/**
 * `<dataDir>/projects/<id>/proposals.json`: Das SDK kennt weder den Status `proposed` noch ein Feld dafür, daher außerhalb des SDK (wie
 * `task-split.ts`). Schreiben hintereinander und atomar (Datei + rename); eine kaputte Datei gilt als leer.
 */
export class ProposalStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; log: Logger }) {}

  private file(projectId: Id): string {
    // Die ID kommt aus der URL: nur sichere Zeichen, nie ein Pfadtrenner oder `..`
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw notFound("Projekt", projectId);
    return join(this.deps.dataDir, "projects", projectId, "proposals.json");
  }

  private async read(projectId: Id): Promise<FileState> {
    const file = this.file(projectId); // wirft bei unsicherer ID, bevor gelesen wird
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("proposals.json konnte nicht gelesen werden; es gilt: keine Vorschläge");
      return { proposals: [] };
    }
    try {
      const parsed = fileSchema.safeParse(JSON.parse(text));
      if (parsed.success) return { ...(parsed.data.pending ? { pending: parsed.data.pending } : {}), proposals: parsed.data.proposals };
    } catch {
      /* unten */
    }
    this.deps.log.warn("proposals.json ist beschädigt und wird ignoriert; es gilt: keine Vorschläge");
    return { proposals: [] };
  }

  private async write(projectId: Id, state: FileState): Promise<void> {
    const file = this.file(projectId);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, ...(state.pending ? { pending: state.pending } : {}), proposals: state.proposals }, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }

  /** Liest und ändert unter der Schreibkette; `fn` darf den Zustand ändern (Rückgabe `undefined` = nicht schreiben) */
  async update<T>(projectId: Id, fn: (state: FileState) => Promise<{ state?: FileState; result: T }> | { state?: FileState; result: T }): Promise<T> {
    const run = this.chain.then(async () => {
      const out = await fn(await this.read(projectId));
      if (out.state) await this.write(projectId, { ...out.state, proposals: out.state.proposals.slice(-MAX_STORED_PROPOSALS) });
      return out.result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async state(projectId: Id): Promise<FileState> {
    await this.chain;
    return this.read(projectId);
  }

  async list(projectId: Id, status?: ProposalStatus): Promise<Proposal[]> {
    const all = (await this.state(projectId)).proposals;
    return (status === undefined ? all : all.filter((p) => p.status === status)).slice().reverse();
  }
}

// ---- Registry ----------------------------------------------------------------------------------------------------

export interface AnalyzerEntry {
  name: string;
  provider: AnalyzerProvider;
}

/** Findet das Analyzer-Plugin im Plugin-Host (nur Erweiterungspunkt `analyzer`) */
export class AnalyzerRegistry {
  constructor(private readonly host: Pick<PluginHost, "get">) {}

  get(name: string): AnalyzerEntry | undefined {
    if (name === "") return undefined;
    const loaded = this.host.get(name);
    if (!loaded || loaded.manifest.extensionPoint !== "analyzer") return undefined;
    return { name, provider: loaded.instance as AnalyzerProvider };
  }

  /** MCP-Server des Plugins im Modus clean-room (`deep` wird nie angefragt) */
  mcpServer(name: string): { command: string; args?: string[] } | undefined {
    const entry = this.get(name);
    if (!entry) return undefined;
    const server = entry.provider.mcpServer(ANALYZER_MODE);
    if (typeof server.command !== "string" || server.command === "") return undefined;
    return { command: server.command, ...(server.args === undefined ? {} : { args: server.args.filter((a): a is string => typeof a === "string") }) };
  }
}

// ---- Dienst ------------------------------------------------------------------------------------------------------

/** Was der Scheduler für ein Projekt vergibt (`next`) */
export type AnalyzerJob = { kind: "analyze" };

/** `claim.analyzer`: was der Worker für den Lauf braucht (keine Zugangsdaten) */
export interface AnalyzerClaim {
  mode: AnalyzerMode;
  maxProposals: number;
  mcpServer: { command: string; args?: string[] };
}

export interface AnalyzerDeps {
  dataDir: string;
  registry: Pick<AnalyzerRegistry, "get" | "mcpServer">;
  store: ProposalStore;
  evidence: Pick<EvidenceStore, "add" | "redact" | "resolveCited">;
  storage: Pick<StorageProvider, "projects">;
  /** Legt die Aufgabe eines bestätigten Vorschlags an (Mensch, Ausgang `createTask`) */
  createTask: (input: NewTask, createdBy?: string) => Promise<Task>;
  /** System-Aufgabe des Projekts für den Lauf (`Learning.systemTask`) */
  systemTask: (tx: StorageProvider, project: Pick<Project, "id">) => Promise<Task>;
  audit: Pick<AuditLog, "record">;
  enabled: (projectId: Id) => boolean;
  provider: (projectId: Id) => string;
  maxProposals: (projectId: Id) => number;
  now: () => Date;
  log: Logger;
}

export class Analyzer {
  constructor(private readonly deps: AnalyzerDeps) {}

  // ---- Start (nur von Hand) ------------------------------------------------

  /** Wirft 409, wenn die Einstellung aus ist, kein Plugin geladen ist oder schon ein Lauf ansteht bzw. läuft; 404 ohne Projekt. */
  async start(projectId: Id, by: string): Promise<{ requestedAt: string }> {
    if (!(await this.deps.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
    if (!this.deps.enabled(projectId)) throw new ApiError(409, "analyzer_disabled", "Die Analyse ist für dieses Projekt nicht eingeschaltet (analyzer.enabled)");
    const name = this.deps.provider(projectId);
    if (!this.deps.registry.mcpServer(name)) throw new ApiError(409, "analyzer_unavailable", "Kein geladenes Analyzer-Plugin gewählt (analyzer.provider)");
    const at = this.deps.now().toISOString();
    await this.deps.store.update(projectId, (state) => {
      if (this.isPending(state.pending)) throw new ApiError(409, "analysis_running", "Für dieses Projekt läuft oder wartet schon eine Analyse");
      return { state: { ...state, pending: { at, by } }, result: undefined };
    });
    return { requestedAt: at };
  }

  private isPending(pending: PendingRun | undefined): pending is PendingRun {
    if (!pending) return false;
    const age = this.deps.now().getTime() - Date.parse(pending.at);
    return Number.isNaN(age) || age < PENDING_MAX_AGE_MS;
  }

  isEnabled(projectId: Id): boolean {
    return this.deps.enabled(projectId);
  }

  async running(projectId: Id): Promise<boolean> {
    return this.isPending((await this.deps.store.state(projectId)).pending);
  }

  // ---- Scheduler und Vergabe ---------------------------------------------------

  /** Scheduler (`LearnerSource`-Muster): ein Lauf steht an, wenn ein Mensch ihn gewünscht hat und er noch nicht vergeben ist. Schreibt nichts. */
  async next(projectId: Id): Promise<AnalyzerJob | undefined> {
    const { pending } = await this.deps.store.state(projectId);
    if (!this.isPending(pending) || pending.claimed === true) return undefined;
    if (this.stillWanted(projectId)) return { kind: "analyze" };
    // Einstellung aus oder Plugin weg, bevor der Job entstand: der Wunsch verfällt (sonst blockierte er einen späteren Start)
    await this.deps.store.update(projectId, (state) => ({ state: { proposals: state.proposals }, result: undefined }));
    return undefined;
  }

  systemTask(tx: StorageProvider, project: Pick<Project, "id">): Promise<Task> {
    return this.deps.systemTask(tx, project);
  }

  /** Ist der Lauf noch gewollt (Einstellung an, Plugin geladen)? Sonst verwirft ihn die Vergabe. */
  stillWanted(projectId: Id): boolean {
    return this.deps.enabled(projectId) && this.deps.registry.mcpServer(this.deps.provider(projectId)) !== undefined;
  }

  /** Was der Worker beim `claim` bekommt; `undefined`, wenn der Lauf nicht (mehr) möglich ist */
  claimInfo(projectId: Id): AnalyzerClaim | undefined {
    if (!this.deps.enabled(projectId)) return undefined;
    const mcpServer = this.deps.registry.mcpServer(this.deps.provider(projectId));
    return mcpServer ? { mode: ANALYZER_MODE, maxProposals: this.deps.maxProposals(projectId), mcpServer } : undefined;
  }

  /** Der Job ist vergeben: kein zweiter Job für denselben Wunsch */
  async markClaimed(projectId: Id): Promise<void> {
    await this.deps.store.update(projectId, (state) => (state.pending ? { state: { ...state, pending: { ...state.pending, claimed: true } }, result: undefined } : { result: undefined }));
  }

  /** Lauf gescheitert, überholt oder verworfen: der Wunsch ist erledigt, es entsteht nichts */
  async failed(projectId: Id): Promise<void> {
    await this.deps.store.update(projectId, (state) => (state.pending ? { state: { proposals: state.proposals }, result: undefined } : { result: undefined }));
    await this.deps.audit.record({ actor: SYSTEM_AUDIT_ACTOR, action: "analyzer.failed", projectId, target: { type: "project", id: projectId }, result: "failed", detail: `mode=${ANALYZER_MODE}` });
  }

  // ---- Ergebnis ------------------------------------------------------------------

  /**
   * Nimmt das rohe Ergebnis des Agents an: prüfen und entschärfen, Nachweise über den Evidence-Store, Vorschläge als `proposed` ablegen.
   * Legt nie eine Aufgabe an. Gibt Zahlen zurück (nie Inhalt).
   */
  async complete(input: { projectId: Id; runId: Id; raw: unknown }): Promise<{ evidence: number; proposals: number; rejected: number }> {
    const { projectId, runId } = input;
    const checked = checkAnalysis(input.raw, { maxProposals: this.deps.maxProposals(projectId), redact: (t) => this.deps.evidence.redact(t) });
    const ids = new Map<string, Id>();
    for (const e of checked.evidence) {
      try {
        const created = await this.deps.evidence.add(projectId, { kind: "note", claim: e.claim, confidence: e.confidence, coverage: e.coverage, limits: e.limits, ref: { text: e.text } });
        ids.set(e.key, created.id);
      } catch (error) {
        this.deps.log.warn("Analyse: Nachweis nicht gespeichert", { projectId, runId, message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
      }
    }
    const stamp = this.deps.now().toISOString();
    const fresh: Proposal[] = [];
    let dropped = checked.rejected.count;
    for (const p of checked.proposals) {
      const evidenceIds = p.evidenceKeys.map((k) => ids.get(k)).filter((id): id is Id => id !== undefined);
      if (evidenceIds.length !== p.evidenceKeys.length) {
        dropped += 1;
        continue;
      }
      fresh.push({ id: uuidv7(this.deps.now().getTime()), runId, title: p.title, body: p.body, priority: p.priority, evidenceIds, status: "proposed", createdAt: stamp });
    }
    await this.deps.store.update(projectId, (state) => ({ state: { proposals: [...state.proposals, ...fresh] }, result: undefined }));
    await this.deps.audit.record({
      actor: SYSTEM_AUDIT_ACTOR,
      action: "analyzer.result",
      projectId,
      target: { type: "run", id: runId },
      result: "ok",
      detail: `mode=${ANALYZER_MODE}; evidence=${ids.size}; proposals=${fresh.length}; rejected=${dropped}`,
    });
    return { evidence: ids.size, proposals: fresh.length, rejected: dropped };
  }

  // ---- Vorschläge ------------------------------------------------------------------

  async list(projectId: Id, status?: ProposalStatus): Promise<Proposal[]> {
    if (!(await this.deps.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
    return this.deps.store.list(projectId, status);
  }

  /** Nachweise der Vorschläge (ohne Dateien), nach ID; gelöschte und fremde fehlen */
  async evidenceOf(projectId: Id, proposals: readonly Proposal[]): Promise<Awaited<ReturnType<EvidenceStore["resolveCited"]>>> {
    return this.deps.evidence.resolveCited(projectId, [...new Set(proposals.flatMap((p) => p.evidenceIds))]);
  }

  /**
   * Ein Mensch bestätigt: genau eine Aufgabe (Quelle `chat`, Anlegerin ist die bestätigende Person); die Nachweise stehen im Text der Aufgabe.
   * Wiederholung gibt dieselbe Aufgabe zurück. Ein verworfener Vorschlag lässt sich nicht bestätigen (409).
   */
  async confirm(projectId: Id, proposalId: Id, by: string): Promise<Proposal> {
    if (!(await this.deps.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
    const done = await this.deps.store.update(projectId, async (state) => {
      const found = state.proposals.find((p) => p.id === proposalId);
      if (!found) throw notFound("Vorschlag", proposalId);
      if (found.status === "confirmed") return { result: { proposal: found, created: false } };
      if (found.status === "dismissed") throw new ApiError(409, "proposal_dismissed", "Der Vorschlag wurde verworfen");
      const task = await this.deps.createTask({ projectId, title: found.title, body: taskBody(found), priority: found.priority, dependsOn: [], createdBy: by }, by);
      const proposal: Proposal = { ...found, status: "confirmed", taskId: task.id, decidedAt: this.deps.now().toISOString(), decidedBy: by };
      return { state: { ...state, proposals: state.proposals.map((p) => (p.id === proposalId ? proposal : p)) }, result: { proposal, created: true } };
    });
    return done.proposal;
  }

  /** Ein Mensch verwirft; wiederholbar. Ein bestätigter Vorschlag lässt sich nicht verwerfen (409). */
  async dismiss(projectId: Id, proposalId: Id, by: string): Promise<Proposal> {
    if (!(await this.deps.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
    const done = await this.deps.store.update(projectId, (state) => {
      const found = state.proposals.find((p) => p.id === proposalId);
      if (!found) throw notFound("Vorschlag", proposalId);
      if (found.status === "dismissed") return { result: { proposal: found, changed: false } };
      if (found.status === "confirmed") throw new ApiError(409, "proposal_confirmed", "Der Vorschlag wurde schon bestätigt");
      const proposal: Proposal = { ...found, status: "dismissed", decidedAt: this.deps.now().toISOString(), decidedBy: by };
      return { state: { ...state, proposals: state.proposals.map((p) => (p.id === proposalId ? proposal : p)) }, result: { proposal, changed: true } };
    });
    return done.proposal;
  }
}

/** Text der Aufgabe: Vorschlag plus Hinweis auf die Nachweise (die Verknüpfung Aufgabe ↔ Nachweis gibt es noch nicht) */
export function taskBody(p: Pick<Proposal, "body" | "evidenceIds">): string {
  const refs = p.evidenceIds.map((id) => `[E:${id.slice(0, 8).toLowerCase()}]`).join(" ");
  return [p.body.trim(), refs === "" ? "" : `Nachweise der Analyse: ${refs}`].filter((x) => x !== "").join("\n\n");
}

