import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EvidenceRecord, Id, Logger, StorageProvider } from "@quine/plugin-sdk";
import { z } from "zod";
import { redactTokenPatterns } from "./agents.js";
import { isPng } from "./artifact-store.js";
import { ApiError, notFound } from "./errors.js";
import {
  EVIDENCE_KINDS,
  MAX_CLAIM_CHARS,
  MAX_FIELD_CHARS,
  clipLines,
  decodeSource,
  encodePayload,
  livePayloadSchema,
  type EvidenceFileRef,
  type EvidenceKind,
  type EvidencePayload,
} from "./evidence-payload.js";
import { uuidv7 } from "./ids.js";
import { MIN_SECRET_LENGTH, encodingsOf } from "./transfer/secrets.js";

/**
 * Evidence-Store (Entscheidung 0043, Baustein A): Nachweise in `storage.evidence`, große Dateien (Logs, Screenshots) unter
 * `<dataDir>/evidence/<projectId>/<sha256>`. Nur der Server schreibt; Worker und Plugins benutzen die API. Vor jedem Speichern
 * werden bekannte Secrets (alle Formen) und typische Token-Muster durch `[geschwärzt]` ersetzt.
 */

/** Ersatztext für geschwärzte Stellen */
export const REDACTED = "[geschwärzt]";
/** Höchstgröße je Datei (Annahme des Betreibers: 5 MB) */
export const EVIDENCE_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Höchstgröße aller Dateien je Projekt (Annahme des Betreibers: 200 MB) */
export const EVIDENCE_MAX_PROJECT_BYTES = 200 * 1024 * 1024;
export const EVIDENCE_LIST_DEFAULT = 100;
export const EVIDENCE_LIST_MAX = 500;

const DIR_NAME = "evidence";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

/** Eingabe zum Anlegen eines Nachweises (Web: nur `note`; Worker: alle Arten) */
export const evidenceInputSchema = z
  .object({
    claim: z.string().trim().min(1).max(MAX_CLAIM_CHARS),
    confidence: z.number().min(0).max(1),
    coverage: z.string().max(MAX_FIELD_CHARS).default(""),
    limits: z.string().max(MAX_FIELD_CHARS).default(""),
    kind: z.enum(EVIDENCE_KINDS),
    ref: z.record(z.string(), z.unknown()),
  })
  .strict();
export type EvidenceInput = z.input<typeof evidenceInputSchema>;

/** Ein Nachweis, wie ihn die API ausgibt: Nutzlast entpackt, fremde `source`-Texte als `legacySource` */
export interface EvidenceView {
  id: Id;
  projectId: Id;
  claim: string;
  confidence: number;
  coverage: string;
  limits: string;
  createdAt: string;
  kind: EvidenceKind | "legacy";
  /** `true`: gelöscht (Inhalt und Datei sind weg, der Datensatz bleibt) */
  deleted: boolean;
  ref?: EvidencePayload["ref"];
  legacySource?: string;
}

/** Nachweis im Planer-Prompt und im Claim: gekürzt, ohne Verweise auf Dateien */
export interface PromptEvidence {
  id: string;
  kind: EvidenceKind;
  claim: string;
  confidence: number;
  coverage: string;
  limits: string;
}
const PROMPT_CLAIM_CHARS = 500;
const PROMPT_FIELD_CHARS = 200;

export interface EvidenceStoreDeps {
  storage: Pick<StorageProvider, "evidence" | "projects">;
  dataDir: string;
  /** Bekannte Secrets des Servers (Rohwerte); Formen leitet der Store selbst ab */
  secrets: () => readonly string[];
  /** Ist die Einstellung `evidence.screenshots` für das Projekt an? */
  screenshotsEnabled: (projectId: Id) => boolean;
  now: () => Date;
  log: Logger;
  maxFileBytes?: number;
  maxProjectBytes?: number;
  /** Schonfrist für unreferenzierte Uploads in ms (Standard 1 Stunde) */
  orphanGraceMs?: number;
}

/** Unreferenzierte Dateien werden erst nach dieser Frist aufgeräumt (ein Upload braucht Zeit bis zum folgenden `add`) */
export const EVIDENCE_ORPHAN_GRACE_MS = 3_600_000;

const fail = (status: 400 | 403 | 409 | 413, code: string, message: string): ApiError => new ApiError(status, code, message);

export class EvidenceStore {
  private readonly root: string;
  readonly maxFileBytes: number;
  private readonly maxProject: number;
  /** Je Projekt hintereinander: Prüfen und Schreiben der Dateien dürfen sich nicht überholen (Projektlimit) */
  private readonly locks = new Map<Id, Promise<unknown>>();

  constructor(private readonly deps: EvidenceStoreDeps) {
    this.root = join(deps.dataDir, DIR_NAME);
    this.maxFileBytes = deps.maxFileBytes ?? EVIDENCE_MAX_FILE_BYTES;
    this.maxProject = deps.maxProjectBytes ?? EVIDENCE_MAX_PROJECT_BYTES;
  }

  // ---- Schwärzung -----------------------------------------------------------------------------------------------------

  /** Ersetzt bekannte Secrets (alle Formen, längste zuerst), Schlüsselblöcke und Token-Muster durch `[geschwärzt]`. */
  redact(text: string): string {
    const forms = new Set<string>();
    for (const secret of this.deps.secrets()) {
      if (secret.length >= 4) forms.add(secret);
      for (const form of encodingsOf(secret)) forms.add(form);
    }
    let out = text.replace(PEM, REDACTED);
    for (const form of [...forms].sort((a, b) => b.length - a.length)) {
      if (form.length >= MIN_SECRET_LENGTH || form.length >= 4) out = out.split(form).join(REDACTED);
    }
    return redactTokenPatterns(out, REDACTED);
  }

  private redactDeep(value: unknown): unknown {
    if (typeof value === "string") return this.redact(value);
    if (Array.isArray(value)) return value.map((v) => this.redactDeep(v));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "sha256" ? v : this.redactDeep(v)]));
    return value;
  }

  // ---- Datensätze -----------------------------------------------------------------------------------------------------

  /**
   * Legt einen Nachweis an: prüft Eingabe und Nutzlast, kürzt Ausschnitte auf höchstens 40 Zeilen, schwärzt alle Texte. Verweist
   * die Nutzlast auf eine Datei, muss sie im Projekt liegen (Hash und Größe stimmen). Wirft 400/404.
   */
  async add(projectId: Id, rawInput: unknown): Promise<EvidenceView> {
    if (!(await this.deps.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
    const input = evidenceInputSchema.parse(rawInput);
    // Erst schwärzen, dann kürzen: Ein Secret an der Schnittgrenze würde sonst angeschnitten und nicht mehr erkannt
    const full = this.redactDeep({ claim: input.claim, coverage: input.coverage, limits: input.limits, ref: input.ref }) as { claim: string; coverage: string; limits: string; ref: Record<string, unknown> };
    const redacted = { ...full, ref: this.clipRef(input.kind, full.ref) };
    const parsed = livePayloadSchema.safeParse({ version: 1, kind: input.kind, ref: redacted.ref });
    if (!parsed.success) throw parsed.error;
    const payload = parsed.data;
    const file = fileRefOf(payload);
    if (payload.kind === "screenshot" && !this.deps.screenshotsEnabled(projectId)) throw fail(403, "screenshots_disabled", "Screenshots sind für dieses Projekt nicht eingeschaltet (evidence.screenshots)");
    let source: string;
    try {
      source = encodePayload(payload);
    } catch (error) {
      throw fail(400, "invalid_request", error instanceof Error ? error.message : "Ungültige Nutzlast");
    }
    const record: EvidenceRecord = {
      id: uuidv7(this.deps.now().getTime()),
      projectId,
      claim: redacted.claim,
      source,
      confidence: input.confidence,
      coverage: redacted.coverage,
      limits: redacted.limits,
      createdAt: this.deps.now().toISOString(),
    };
    // Mit Dateiverweis: Prüfen und Anlegen unter der Projektsperre, damit kein gleichzeitiges Löschen die Datei dazwischen entfernt
    if (!file) return toView(await this.deps.storage.evidence.insert(record));
    return this.exclusive(projectId, async () => {
      await this.assertFile(projectId, file);
      return toView(await this.deps.storage.evidence.insert(record));
    });
  }

  /** Kürzt die Ausschnitte der Art (snippet: `code`, run: `excerpt`, test: `summary`) auf 40 Zeilen. */
  private clipRef(kind: EvidenceKind, ref: Record<string, unknown>): Record<string, unknown> {
    const field = kind === "snippet" ? "code" : kind === "run" ? "excerpt" : kind === "test" ? "summary" : undefined;
    const value = field === undefined ? undefined : ref[field];
    if (field === undefined || typeof value !== "string") return ref;
    const clipped = clipLines(value);
    const out: Record<string, unknown> = { ...ref, [field]: clipped };
    // Zeilenbereich eines Ausschnitts bleibt wie gemeldet; nur der Text wird gekürzt
    return out;
  }

  async get(id: Id): Promise<EvidenceView | undefined> {
    const record = await this.deps.storage.evidence.get(id);
    return record ? toView(record) : undefined;
  }

  async require(id: Id): Promise<EvidenceView> {
    const view = await this.get(id);
    if (!view) throw notFound("Nachweis", id);
    return view;
  }

  /** Nachweise eines Projekts, neueste zuerst */
  async list(projectId: Id, opts: { kind?: EvidenceKind; limit?: number } = {}): Promise<EvidenceView[]> {
    const limit = Math.min(Math.max(opts.limit ?? EVIDENCE_LIST_DEFAULT, 1), EVIDENCE_LIST_MAX);
    const all = (await this.deps.storage.evidence.list({ projectId })).map(toView);
    return all
      .filter((e) => opts.kind === undefined || e.kind === opts.kind)
      .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit);
  }

  /** Alle Nachweise eines Projekts in knapper Form (ID, Projekt, gelöscht?), ohne Obergrenze: für die Prüfung von Zitaten in Plänen. `within`: die laufende Transaktion (sonst blockiert das Lesen über den eigenen Zugang) */
  async citable(projectId: Id, within: Pick<StorageProvider, "evidence"> = this.deps.storage): Promise<{ id: Id; projectId: Id; deleted: boolean }[]> {
    return (await within.evidence.list({ projectId })).map((r) => ({ id: r.id, projectId: r.projectId, deleted: decodeSource(r.source).state === "deleted" }));
  }

  /** Die zitierten Nachweise eines Projekts (volle IDs); fremde und unbekannte IDs fehlen. Ohne Dateiinhalt. */
  async resolveCited(projectId: Id, ids: readonly Id[]): Promise<EvidenceView[]> {
    const wanted = new Set(ids);
    return (await this.deps.storage.evidence.list({ projectId })).filter((r) => wanted.has(r.id)).map(toView);
  }

  /**
   * Auswahl für den Planer-Prompt (Entscheidung 0043, Baustein B): zuerst Lauf-Nachweise der Aufgabe (`runIds`), dann der Rest des
   * Projekts nach Konfidenz; ohne Löschmarker und ohne `legacy`. Obergrenze für Anzahl und Zeichen; Texte sind schon beim Speichern
   * geschwärzt und werden hier gekürzt. `id` ist die Kurz-ID, bei mehrdeutiger Kurz-ID die volle ID (dann nur in `evidenceIds` nennbar).
   */
  async forPrompt(projectId: Id, opts: { runIds?: ReadonlySet<Id>; maxItems: number; maxChars: number }, within: Pick<StorageProvider, "evidence"> = this.deps.storage): Promise<PromptEvidence[]> {
    const all = (await within.evidence.list({ projectId })).map(toView);
    const counts = new Map<string, number>();
    for (const e of all) counts.set(e.id.slice(0, 8).toLowerCase(), (counts.get(e.id.slice(0, 8).toLowerCase()) ?? 0) + 1);
    const linked = (e: EvidenceView): boolean => e.kind === "run" && e.ref !== undefined && "runId" in e.ref && opts.runIds?.has(e.ref.runId as Id) === true;
    const usable = all.filter((e) => !e.deleted && e.kind !== "legacy");
    const byConfidence = (a: EvidenceView, b: EvidenceView): number => b.confidence - a.confidence || (a.createdAt < b.createdAt ? 1 : -1);
    const ranked = [...usable.filter(linked).sort(byConfidence), ...usable.filter((e) => !linked(e)).sort(byConfidence)];
    const out: PromptEvidence[] = [];
    let used = 0;
    for (const e of ranked) {
      if (out.length >= opts.maxItems) break;
      const short = e.id.slice(0, 8).toLowerCase();
      const item: PromptEvidence = {
        id: counts.get(short) === 1 ? short : e.id,
        kind: e.kind as EvidenceKind,
        claim: e.claim.slice(0, PROMPT_CLAIM_CHARS),
        confidence: e.confidence,
        coverage: e.coverage.slice(0, PROMPT_FIELD_CHARS),
        limits: e.limits.slice(0, PROMPT_FIELD_CHARS),
      };
      const size = item.claim.length + item.coverage.length + item.limits.length + 40;
      if (used + size > opts.maxChars) break;
      used += size;
      out.push(item);
    }
    return out;
  }

  // ---- Löschen --------------------------------------------------------------------------------------------------------

  /**
   * Löscht einen Nachweis als Löschmarker: Behauptung, Ausschnitt und Datei sind weg, der Datensatz bleibt (zitierte Nachweise
   * erscheinen im Plan als „gelöscht“). Das SDK-`Repo` hat kein `delete` (siehe inbox/2026-12-14-evidence-repo-delete.md).
   */
  async remove(id: Id): Promise<EvidenceView> {
    const first = await this.deps.storage.evidence.get(id);
    if (!first) throw notFound("Nachweis", id);
    return this.exclusive(first.projectId, async () => {
      const record = await this.deps.storage.evidence.get(id);
      if (!record) throw notFound("Nachweis", id);
      const decoded = decodeSource(record.source);
      if (decoded.state === "deleted") return toView(record);
      const file = decoded.state === "payload" ? fileRefOf(decoded.payload) : undefined;
      const kind: EvidenceKind = decoded.state === "payload" ? decoded.payload.kind : "note";
      const updated = await this.deps.storage.evidence.update(id, { claim: "", coverage: "", limits: "", source: encodePayload({ version: 1, kind, deleted: true }) });
      if (file) await this.dropFileIfUnused(record.projectId, file.sha256);
      return toView(updated);
    });
  }

  /** Löschen des Projekts: Dateiordner weg, alle Nachweise als gelöscht markiert. Haken für den Projekt-Löschpfad (gibt es noch nicht). */
  async removeProject(projectId: Id): Promise<{ records: number }> {
    if (!UUID.test(projectId)) throw fail(400, "invalid_request", "Ungültige Projekt-ID");
    return this.exclusive(projectId, async () => {
      let records = 0;
      for (const record of await this.deps.storage.evidence.list({ projectId })) {
        if (decodeSource(record.source).state === "deleted") continue;
        const decoded = decodeSource(record.source);
        const kind: EvidenceKind = decoded.state === "payload" ? decoded.payload.kind : "note";
        await this.deps.storage.evidence.update(record.id, { claim: "", coverage: "", limits: "", source: encodePayload({ version: 1, kind, deleted: true }) });
        records += 1;
      }
      await rm(join(this.root, projectId), { recursive: true, force: true });
      return { records };
    });
  }

  // ---- Dateien --------------------------------------------------------------------------------------------------------

  private dirOf(projectId: Id): string {
    if (!UUID.test(projectId)) throw fail(400, "invalid_request", "Ungültige Projekt-ID");
    return join(this.root, projectId);
  }

  private pathOf(projectId: Id, sha256: string): string {
    if (!SHA256.test(sha256)) throw fail(400, "invalid_request", "Ungültiger Hash");
    return join(this.dirOf(projectId), sha256);
  }

  private exclusive<T>(projectId: Id, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(projectId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(projectId, tail);
    void tail.then(() => {
      if (this.locks.get(projectId) === tail) this.locks.delete(projectId);
    });
    return run;
  }

  /** Summe der Dateien eines Projekts in Bytes */
  async projectBytes(projectId: Id): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.dirOf(projectId));
    } catch {
      return 0;
    }
    let total = 0;
    for (const name of names) if (SHA256.test(name)) total += (await stat(join(this.dirOf(projectId), name))).size;
    return total;
  }

  /**
   * Speichert eine Datei unter ihrem Hash. Screenshots: nur PNG und nur mit der Einstellung `evidence.screenshots`; alles andere
   * muss gültiger UTF-8-Text sein und wird vor dem Speichern geschwärzt (der Hash gilt für den geschwärzten Inhalt). Gleiche Inhalte
   * zählen einmal. 413 bei mehr als 5 MB je Datei oder 200 MB je Projekt.
   */
  async saveFile(projectId: Id, data: Uint8Array, opts: { name: string; screenshot?: boolean }): Promise<EvidenceFileRef> {
    const dir = this.dirOf(projectId);
    if (!(await this.deps.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
    if (data.byteLength === 0) throw fail(400, "invalid_request", "Die Datei ist leer");
    if (data.byteLength > this.maxFileBytes) throw this.tooLarge(`Die Datei ist größer als ${this.maxFileBytes} Bytes`);
    let bytes: Buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (opts.screenshot) {
      if (!this.deps.screenshotsEnabled(projectId)) throw fail(403, "screenshots_disabled", "Screenshots sind für dieses Projekt nicht eingeschaltet (evidence.screenshots)");
      if (!isPng(bytes)) throw fail(400, "invalid_evidence_file", "Ein Screenshot muss ein PNG sein");
    } else {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw fail(400, "invalid_evidence_file", "Nur Text (UTF-8) oder PNG-Screenshots sind erlaubt");
      }
      if (text.includes("\u0000")) throw fail(400, "invalid_evidence_file", "Nur Text (UTF-8) oder PNG-Screenshots sind erlaubt");
      bytes = Buffer.from(this.redact(text), "utf8");
      if (bytes.length > this.maxFileBytes) throw this.tooLarge(`Die Datei ist größer als ${this.maxFileBytes} Bytes`);
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const name = safeName(opts.name);
    return this.exclusive(projectId, async () => {
      const target = join(dir, sha256);
      const existing = await stat(target).then((s) => s.size, () => undefined);
      if (existing === undefined) {
        let used = await this.projectBytes(projectId);
        if (used + bytes.length > this.maxProject) {
          await this.sweepOrphans(projectId);
          used = await this.projectBytes(projectId);
        }
        if (used + bytes.length > this.maxProject) throw this.tooLarge(`Das Projekt hat sein Limit für Nachweis-Dateien erreicht (${this.maxProject} Bytes)`);
        await mkdir(dir, { recursive: true });
        const temp = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
        try {
          await writeFile(temp, bytes, { mode: 0o600 });
          await rename(temp, target);
        } catch (error) {
          await unlink(temp).catch(() => undefined);
          throw error;
        }
      } else {
        // Schon vorhanden (gleicher Inhalt): Zeitstempel erneuern, damit die Schonfrist für diesen Upload neu beginnt und das
        // Aufräumen eine alte, nie referenzierte Datei nicht vor dem folgenden add löscht
        const now = this.deps.now();
        await utimes(target, now, now);
      }
      return { name, sha256, bytes: bytes.length };
    });
  }

  /**
   * Entfernt Dateien, auf die kein nicht gelöschter Nachweis verweist, und alte `.tmp-`-Reste, sofern sie älter als die Schonfrist
   * sind. Läuft nur innerhalb der Projektsperre (ruft selbst kein `exclusive` auf).
   */
  private async sweepOrphans(projectId: Id): Promise<number> {
    const dir = this.dirOf(projectId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return 0;
    }
    const referenced = new Set<string>();
    for (const record of await this.deps.storage.evidence.list({ projectId })) {
      const decoded = decodeSource(record.source);
      const ref = decoded.state === "payload" ? fileRefOf(decoded.payload) : undefined;
      if (ref) referenced.add(ref.sha256);
    }
    const limit = this.deps.now().getTime() - (this.deps.orphanGraceMs ?? EVIDENCE_ORPHAN_GRACE_MS);
    let removed = 0;
    for (const name of names) {
      const orphan = SHA256.test(name) ? !referenced.has(name) : name.startsWith(".tmp-");
      if (!orphan) continue;
      const mtime = await stat(join(dir, name)).then((s) => s.mtimeMs, () => undefined);
      if (mtime === undefined || mtime > limit) continue;
      await rm(join(dir, name), { force: true });
      removed += 1;
    }
    return removed;
  }

  /** Räumt unreferenzierte Uploads eines Projekts auf (unter der Projektsperre); Anzahl entfernter Dateien */
  sweepProjectOrphans(projectId: Id): Promise<number> {
    this.dirOf(projectId);
    return this.exclusive(projectId, () => this.sweepOrphans(projectId));
  }

  /** Räumt alle Projekte mit Dateiordner auf (stündlicher Lauf) */
  async sweepAll(): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!UUID.test(name)) continue;
      try {
        removed += await this.sweepProjectOrphans(name);
      } catch (error) {
        this.deps.log.warn("Aufräumen der Nachweis-Dateien fehlgeschlagen", { projectId: name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return removed;
  }

  private tooLarge(message: string): ApiError {
    return fail(413, "evidence_too_large", message);
  }

  private async assertFile(projectId: Id, file: EvidenceFileRef): Promise<void> {
    const size = await stat(this.pathOf(projectId, file.sha256)).then((s) => s.size, () => undefined);
    if (size === undefined || size !== file.bytes) throw fail(400, "invalid_evidence_file", "Die Datei des Nachweises ist nicht im Projekt gespeichert (Hash oder Größe passen nicht)");
  }

  private async dropFileIfUnused(projectId: Id, sha256: string): Promise<void> {
    for (const other of await this.deps.storage.evidence.list({ projectId })) {
      const decoded = decodeSource(other.source);
      if (decoded.state === "payload" && fileRefOf(decoded.payload)?.sha256 === sha256) return;
    }
    await rm(this.pathOf(projectId, sha256), { force: true });
  }

  /** Liest die Datei eines Nachweises und prüft den Hash erneut (409 `evidence_corrupt` bei Abweichung); `undefined` ohne Datei. */
  async readFile(id: Id): Promise<{ name: string; bytes: Buffer; screenshot: boolean } | undefined> {
    const record = await this.deps.storage.evidence.get(id);
    if (!record) throw notFound("Nachweis", id);
    const decoded = decodeSource(record.source);
    if (decoded.state !== "payload") return undefined;
    const file = fileRefOf(decoded.payload);
    if (!file) return undefined;
    let bytes: Buffer;
    try {
      bytes = await readFile(this.pathOf(record.projectId, file.sha256));
    } catch {
      return undefined;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      this.deps.log.warn("Nachweis-Datei stimmt nicht mit ihrem Hash überein", { evidenceId: id });
      throw fail(409, "evidence_corrupt", "Die Datei des Nachweises stimmt nicht mehr mit ihrem Hash überein");
    }
    return { name: file.name, bytes, screenshot: decoded.payload.kind === "screenshot" };
  }
}

function fileRefOf(payload: EvidencePayload): EvidenceFileRef | undefined {
  if (payload.kind === "screenshot") return { name: payload.ref.name, sha256: payload.ref.sha256, bytes: payload.ref.bytes };
  if (payload.kind === "run" || payload.kind === "test") return payload.ref.file;
  return undefined;
}

/** Dateiname ohne Pfad und Sonderzeichen (nur Anzeige; abgelegt wird unter dem Hash) */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 200);
  return clean === "" ? "datei" : clean;
}

export function toView(record: EvidenceRecord): EvidenceView {
  const base = { id: record.id, projectId: record.projectId, claim: record.claim, confidence: record.confidence, coverage: record.coverage, limits: record.limits, createdAt: record.createdAt };
  const decoded = decodeSource(record.source);
  if (decoded.state === "deleted") return { ...base, kind: decoded.kind, deleted: true };
  if (decoded.state === "payload") return { ...base, kind: decoded.payload.kind, deleted: false, ref: decoded.payload.ref };
  return { ...base, kind: "legacy", deleted: false, legacySource: decoded.text.slice(0, MAX_FIELD_CHARS) };
}
