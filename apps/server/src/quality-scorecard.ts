import type { Id, Logger, Project, ScmProvider, Task } from "@quine/plugin-sdk";
import { parseAudit, type AuditFormat, type Finding } from "./audit-parsers.js";
import { REGISTRY, type BoolSettingDef, type ChoiceSettingDef, type IntSettingDef, type SettingsService } from "./settings.js";
import { CHECK_IDS, measureSchema, type Baseline, type CheckId, type Evaluated, type Level, type Measure, type QualityStore, type StoredResult } from "./quality-store.js";
import { neutralize, withMarker } from "./ticket-comment.js";

export { CHECK_IDS, type CheckId, type Level, type Measure, type Evaluated } from "./quality-store.js";

/**
 * Qualitäts-Scorecard je Projekt (Standard aus): Der Worker misst nach dem Bau in der Sandbox Rohwerte (`Measure`); der Server
 * bewertet sie mit den reinen Regeln unten gegen den gespeicherten Stand von main (`previous` → `value`), schreibt sie in
 * `quality.json`, kommentiert den PR (je Kopf einmal) und lässt die Stufe `block` im Auto-Merge wie einen wichtigen Befund wirken
 * (`blockerFor`). Der Worker schreibt nie in die Datenbank und nie in diese Datei.
 */

/** Puffer über `quality.timeoutMinutes` hinaus, nach dem eine nie eingetroffene Messung als übersprungen gilt */
export const MISSING_GRACE_MINUTES = 10;

export interface RuleOptions {
  /** Zehntel-Prozentpunkte, um die die Abdeckung sinken darf */
  tolerance: number;
  /** Prozent, um die die Bundle-Größe wachsen darf */
  maxGrowthPercent: number;
  /** Nur `docs`: `behaviorChange` des freigegebenen Plans (`undefined` = unbekannt = bisheriges Verhalten) */
  behaviorChange?: boolean;
}

const NO_CHANGE = "keine Verhaltensänderung";
const AUDIT_REBASE = "Der Stand von main stammt aus einem anderen Schlüsselformat (Format gewechselt oder Stand aus der Zeit vor quality.audit.format); er wird mit dem nächsten Merge neu aufgenommen, bis dahin kein Vergleich";

/** Befund → Vergleichsschlüssel `<paket>:<advisory-id>:<schwere>` (höchstens 200 Zeichen, wie `Measure.items`) */
export const auditKey = (f: Pick<Finding, "package" | "advisoryId" | "severity">): string => `${f.package}:${f.advisoryId}:${f.severity}`.slice(0, 200);

/**
 * Liest die Rohausgabe der Audit-Messung mit dem Parser des Formats (Entscheidung 0047, Baustein D) und macht daraus den Rohwert
 * mit Schlüsseln. Unlesbare, abgeschnittene oder fehlende Ausgabe ist `skipped` mit Grund, nie „0 Befunde“ und nie grün. Der Exit-Code
 * zählt nicht: Die Werkzeuge melden Befunde mit Code ≠ 0. Ein Rohwert ohne `output` (alter Worker, schon gelesen, übersprungen) bleibt
 * unverändert; die Rohausgabe wird nie weitergereicht.
 */
export function resolveAudit(m: Measure, format: AuditFormat): Measure {
  const { output, code, truncated, ...rest } = m;
  if (m.id !== "audit" || m.state !== "ok" || output === undefined) return rest;
  if (truncated === true) return { id: "audit", state: "skipped", detail: "Die Ausgabe des Audit-Befehls war zu lang und wurde abgeschnitten; sie gilt nicht als Befundliste" };
  const parsed = parseAudit(format, output);
  if (!parsed.ok) return { id: "audit", state: "skipped", detail: `Die Ausgabe ist nicht im Format ${format} lesbar (${parsed.reason}${code !== undefined ? `, Code ${code}` : ""}); Prüfung nicht ausgeführt`.slice(0, 500) };
  const items = [...new Set(parsed.findings.map(auditKey))].sort();
  const total = parsed.findings.length + parsed.dropped;
  return { id: "audit", state: "ok", format, value: total, items, ...(parsed.dropped > 0 ? { detail: `${parsed.dropped} weitere Befunde nicht einzeln verglichen` } : {}) };
}

/** Rohwerte des Workers für die Bewertung vorbereiten: nur die Audit-Messung wird gelesen */
export function resolveMeasures(measures: readonly Measure[], format: AuditFormat): Measure[] {
  return measures.map((m) => resolveAudit(m, format));
}

export type Outcome = Pick<Evaluated, "status" | "value" | "previous" | "detail">;

const fmt = (n: number): string => String(Math.round(n * 100) / 100);

/** Die Regel einer Prüfung: Rohwert (jetzt) gegen den Rohwert des Stands von main (oder `undefined`). Rein, ohne Zugriff auf Dateien. */
export function evaluateCheck(id: CheckId, cur: Measure, prev: Measure | undefined, opts: RuleOptions): Outcome {
  if (cur.state === "skipped") return { status: "skipped", ...(cur.detail !== undefined ? { detail: cur.detail } : {}) };
  if (cur.state === "error") return { status: "red", ...(cur.detail !== undefined ? { detail: cur.detail } : { detail: "Die Prüfung ist fehlgeschlagen" }) };
  if (id === "docs") {
    const changed = cur.items ?? [];
    // Pakete zählen nur mit Nicht-Test-Dateien: nur Tests, Fixtures oder Konfiguration geändert = keine Verhaltensänderung
    if (changed.length === 0) return { status: "skipped", value: 0, detail: NO_CHANGE };
    if ((cur.value ?? 0) >= 1) return { status: "green", value: changed.length, detail: "SPEC.md oder ARCHITECTURE.md angepasst" };
    // Der Planer meldet einen reinen Umbau; die Scorecard prüft nach: übersprungen nur, wenn keine öffentliche Oberfläche berührt ist
    const claimed = opts.behaviorChange === false;
    if (claimed && cur.surface !== undefined && cur.surface.length === 0) return { status: "skipped", value: changed.length, detail: NO_CHANGE };
    const surface = claimed && cur.surface !== undefined ? ` (Plan meldet keine Verhaltensänderung, berührt aber die öffentliche Oberfläche: ${cur.surface.slice(0, 5).join(", ")})` : "";
    return { status: "red", value: changed.length, detail: `Geänderte Pakete ohne Änderung an SPEC.md/ARCHITECTURE.md: ${changed.slice(0, 5).join(", ")}${surface}` };
  }
  if (cur.value === undefined && id !== "audit") return { status: "skipped", detail: "Kein Wert gemessen" };
  if (prev === undefined || prev.state !== "ok") return { status: "skipped", ...(cur.value !== undefined ? { value: cur.value } : {}), detail: "Kein Vergleichswert von main" };
  switch (id) {
    case "coverage": {
      const now = cur.value as number;
      const old = prev.value;
      if (old === undefined) return { status: "skipped", value: now, detail: "Kein Vergleichswert von main" };
      const ok = now >= old - opts.tolerance / 10;
      return { status: ok ? "green" : "red", value: now, previous: old, ...(ok ? {} : { detail: `Abdeckung von ${fmt(old)} % auf ${fmt(now)} % gesunken` }) };
    }
    case "lint": {
      const now = cur.value as number;
      const old = prev.value;
      if (old === undefined) return { status: "skipped", value: now, detail: "Kein Vergleichswert von main" };
      const ok = now <= old;
      return { status: ok ? "green" : "red", value: now, previous: old, ...(ok ? {} : { detail: `${fmt(now - old)} neue Warnungen` }) };
    }
    case "bundle": {
      const now = cur.value as number;
      const old = prev.value;
      if (old === undefined) return { status: "skipped", value: now, detail: "Kein Vergleichswert von main" };
      const limit = old * (1 + opts.maxGrowthPercent / 100);
      const ok = now <= limit;
      return { status: ok ? "green" : "red", value: now, previous: old, ...(ok ? {} : { detail: `Größe von ${fmt(old)} auf ${fmt(now)} Bytes gewachsen (erlaubt: ${opts.maxGrowthPercent} %)` }) };
    }
    case "audit": {
      const items = cur.items ?? [];
      const value = cur.value ?? items.length;
      // Schlüssel verschiedener Formate (und des alten Worker-Parsers) sind nicht vergleichbar: erster Vergleich = Neuaufnahme der Basis, nie rot
      if (cur.format !== prev.format) return { status: "skipped", value, detail: AUDIT_REBASE };
      const known = new Set(prev.items ?? []);
      const fresh = items.filter((i) => !known.has(i));
      const note = cur.detail !== undefined ? ` (${cur.detail})` : "";
      return { status: fresh.length === 0 ? "green" : "red", value, previous: prev.value ?? (prev.items ?? []).length, ...(fresh.length > 0 ? { detail: `Neue Befunde: ${fresh.slice(0, 5).join(", ")}${fresh.length > 5 ? ` (+${fresh.length - 5})` : ""}${note}` } : cur.detail !== undefined ? { detail: cur.detail } : {}) };
    }
  }
}

/** Gesundheitswert: Anteil grüner Prüfungen in Prozent, übersprungene zählen nicht; `undefined`, wenn nichts bewertet wurde */
export function healthOf(checks: readonly Pick<Evaluated, "status">[]): number | undefined {
  const green = checks.filter((c) => c.status === "green").length;
  const red = checks.filter((c) => c.status === "red").length;
  return green + red === 0 ? undefined : Math.round((green / (green + red)) * 100);
}

/** Die Stufe `docs` ist höchstens `warn` (auch wenn ein alter Wert `block` enthält) */
export const clampLevel = (id: CheckId, level: Level): Level => (id === "docs" && level === "block" ? "warn" : level);

/** Bewertet einen Satz Rohwerte gegen den Stand von main; Prüfungen ohne Messung fehlen im Ergebnis. */
export function evaluateAll(measures: readonly Measure[], baseline: readonly Measure[] | undefined, levels: Record<CheckId, Level>, opts: RuleOptions): Evaluated[] {
  const out: Evaluated[] = [];
  for (const id of CHECK_IDS) {
    const cur = measures.find((m) => m.id === id);
    if (!cur) continue;
    const r = evaluateCheck(id, cur, baseline?.find((m) => m.id === id), opts);
    out.push({ id, level: clampLevel(id, levels[id]), ...r });
  }
  return out;
}

/** Ein Rohwert aus dem Worker-Body: ungültige und unbekannte Einträge werden still ausgelassen (alte und neue Worker) */
export function parseMeasures(raw: unknown): Measure[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Measure[] = [];
  for (const item of raw.slice(0, 50)) {
    const p = measureSchema.safeParse(item);
    if (!p.success || seen.has(p.data.id)) continue;
    seen.add(p.data.id);
    out.push(p.data);
  }
  return out;
}

const def = <T extends BoolSettingDef | IntSettingDef | ChoiceSettingDef>(key: string): T | undefined => REGISTRY.find((e) => e.key === key) as T | undefined;
const ENABLED = def<BoolSettingDef>("quality.scorecard");
const LEVEL_DEFS = Object.fromEntries(CHECK_IDS.map((id) => [id, def<ChoiceSettingDef>(`quality.${id}.level`)])) as Record<CheckId, ChoiceSettingDef | undefined>;
const TOLERANCE = def<IntSettingDef>("quality.coverage.tolerance");
const GROWTH = def<IntSettingDef>("quality.bundle.maxGrowthPercent");
const TIMEOUT = def<IntSettingDef>("quality.timeoutMinutes");
const AUDIT_FORMAT = def<ChoiceSettingDef>("quality.audit.format");

export type QualityBlocker = { code: "quality-block" | "quality-missing"; text: string };

export interface QualityView {
  head: string;
  health?: number;
  checks: Evaluated[];
}

export interface QualityDeps {
  store: QualityStore;
  settings: Pick<SettingsService, "resolve">;
  scm: { get(name: string): { scm: ScmProvider } | undefined };
  now: () => Date;
  log: Logger;
  /** Plan-ID des jüngsten freigegebenen Plans der Aufgabe; ohne: das Flag `behaviorChange` ist unbekannt */
  approvedPlanId?: (taskId: Id) => Promise<Id | undefined>;
}

const MESSAGE = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 300) ?? "";
const LABEL: Record<CheckId, string> = { coverage: "Testabdeckung", lint: "Lint-/Typ-Warnungen", bundle: "Bundle-Größe", audit: "Sicherheits-Scan", docs: "Doku" };
const ICON = { green: "🟢", red: "🔴", skipped: "⚪" } as const;

/** Kommentartext je Kopf: Ampel je Prüfung mit „alt → neu“; Werte aus fremder Hand werden entschärft */
export function commentText(head: string, checks: readonly Evaluated[], health: number | undefined): string {
  const lines = checks.map((c) => {
    const icon = c.status === "red" && c.level === "info" ? "🟡" : c.status === "red" && c.level === "warn" ? "🟡" : ICON[c.status];
    const values = c.value === undefined ? "" : c.previous === undefined ? ` (${fmt(c.value)})` : ` (${fmt(c.previous)} → ${fmt(c.value)})`;
    const detail = c.detail ? ` – ${c.detail.replace(/[`\r\n]/g, " ")}` : "";
    return `- ${icon} ${LABEL[c.id]} [${c.level}]${values}${detail}`;
  });
  const head1 = `**Qualitäts-Scorecard** für Commit ${head.slice(0, 12)}${health === undefined ? "" : ` – Gesundheitswert ${health} %`}`;
  return neutralize([head1, "", ...lines].join("\n"));
}

export class QualityScorecard {
  constructor(private readonly deps: QualityDeps) {}

  /** Ist die Scorecard für das Projekt an? Aus = es läuft nichts, nichts wird gelesen oder geschrieben. */
  enabled(projectId: Id): boolean {
    return ENABLED !== undefined && this.deps.settings.resolve(ENABLED, projectId).value === true;
  }

  levels(projectId: Id): Record<CheckId, Level> {
    const out = {} as Record<CheckId, Level>;
    for (const id of CHECK_IDS) {
      const d = LEVEL_DEFS[id];
      const v = d ? (this.deps.settings.resolve(d, projectId).value as Level) : "warn";
      out[id] = clampLevel(id, v);
    }
    return out;
  }

  /** Format der Audit-Ausgabe (Einstellung `quality.audit.format`, Standard `npm-audit`) */
  auditFormat(projectId: Id): AuditFormat {
    return (AUDIT_FORMAT ? this.deps.settings.resolve(AUDIT_FORMAT, projectId).value : "npm-audit") as AuditFormat;
  }

  private options(projectId: Id): RuleOptions {
    return {
      tolerance: TOLERANCE ? this.deps.settings.resolve(TOLERANCE, projectId).value : 0,
      maxGrowthPercent: GROWTH ? this.deps.settings.resolve(GROWTH, projectId).value : 5,
    };
  }

  /** Nimmt die Rohwerte des Workers an: bewerten, speichern. Aus: nichts tun (`accepted: 0`). */
  async accept(info: { taskId: Id; projectId: Id; runId?: string }, body: { headSha: string; checks: unknown; baseline?: { sha: string; checks: unknown } }): Promise<{ accepted: number }> {
    if (!this.enabled(info.projectId)) return { accepted: 0 };
    // Vom Worker gemessener Stand der Merge-Basis: nur übernehmen, solange der Server noch keinen Stand von main kennt
    if (body.baseline && (await this.baselineNeeded(info.projectId))) {
      const baseMeasures = resolveMeasures(parseMeasures(body.baseline.checks), this.auditFormat(info.projectId));
      if (baseMeasures.length > 0) await this.deps.store.addBaseline(info.projectId, { sha: body.baseline.sha, at: this.deps.now().toISOString(), measures: baseMeasures });
    }
    const measures = resolveMeasures(parseMeasures(body.checks), this.auditFormat(info.projectId));
    const base: Baseline | undefined = await this.deps.store.latestBaseline(info.projectId);
    const behaviorChange = await this.behaviorChangeOf(info.taskId);
    const checks = evaluateAll(measures, base?.measures, this.levels(info.projectId), { ...this.options(info.projectId), ...(behaviorChange !== undefined ? { behaviorChange } : {}) });
    const health = healthOf(checks);
    await this.deps.store.saveResult(info.taskId, {
      head: body.headSha,
      at: this.deps.now().toISOString(),
      projectId: info.projectId,
      ...(info.runId !== undefined ? { runId: info.runId } : {}),
      measures,
      checks,
      ...(health !== undefined ? { health } : {}),
    });
    return { accepted: measures.length };
  }

  /** Merkt das Flag `behaviorChange` eines Plans (Fehler nur warnen: fehlendes Flag = bisheriges Verhalten) */
  async recordPlanFlag(taskId: Id, planId: Id, behaviorChange: boolean | undefined): Promise<void> {
    if (behaviorChange === undefined) return;
    try {
      await this.deps.store.setPlanFlag(planId, taskId, behaviorChange);
    } catch (error) {
      this.deps.log.warn("Qualitäts-Scorecard: Flag behaviorChange konnte nicht gespeichert werden", { taskId, message: MESSAGE(error) });
    }
  }

  private async behaviorChangeOf(taskId: Id): Promise<boolean | undefined> {
    try {
      const planId = await this.deps.approvedPlanId?.(taskId);
      return planId === undefined ? undefined : await this.deps.store.planFlag(planId);
    } catch (error) {
      this.deps.log.warn("Qualitäts-Scorecard: Flag behaviorChange konnte nicht gelesen werden", { taskId, message: MESSAGE(error) });
      return undefined;
    }
  }

  /**
   * Sperre für den Merge (Auto-Merge und später ein „Mergen“-Knopf): `quality-block`, wenn für genau diesen Kopf mindestens eine
   * Prüfung der Stufe `block` rot ist. Fehlt das Ergebnis, `quality-missing`, bis `quality.timeoutMinutes` plus Puffer vergangen
   * sind; danach gilt die Messung als übersprungen (ein ausgefallener Worker sperrt nicht ewig). Aus: immer `undefined`.
   */
  async blockerFor(taskId: Id, projectId: Id, headSha: string): Promise<QualityBlocker | undefined> {
    if (!this.enabled(projectId)) return undefined;
    try {
      const result = await this.deps.store.result(taskId, headSha);
      if (result) {
        // Stufen zum Messzeitpunkt zählen
        const red = result.checks.filter((c) => c.level === "block" && c.status === "red");
        if (red.length === 0) return undefined;
        return { code: "quality-block", text: `Die Qualitäts-Scorecard ist rot (Stufe block): ${red.map((c) => LABEL[c.id]).join(", ")}.` };
      }
      await this.deps.store.markWaiting(taskId, headSha);
      const waiting = await this.deps.store.waitingOf(taskId);
      const minutes = (TIMEOUT ? this.deps.settings.resolve(TIMEOUT, projectId).value : 10) + MISSING_GRACE_MINUTES;
      if (waiting && this.deps.now().getTime() - Date.parse(waiting.since) >= minutes * 60_000) return undefined;
      return { code: "quality-missing", text: `Die Qualitäts-Scorecard hat den Commit ${headSha.slice(0, 12)} noch nicht gemessen.` };
    } catch (error) {
      this.deps.log.warn("Qualitäts-Scorecard konnte nicht gelesen werden; es wird nicht blockiert", { taskId, message: MESSAGE(error) });
      return undefined;
    }
  }

  /** Soll der Worker die Merge-Basis mitmessen? Nur bei eingeschalteter Scorecard und ohne gespeicherten Stand von main. Fehler: nein. */
  async baselineNeeded(projectId: Id): Promise<boolean> {
    if (!this.enabled(projectId)) return false;
    try {
      return (await this.deps.store.latestBaseline(projectId)) === undefined;
    } catch (error) {
      this.deps.log.warn("Qualitäts-Scorecard: Stand von main konnte nicht gelesen werden", { projectId, message: MESSAGE(error) });
      return false;
    }
  }

  /**
   * Der PR der Aufgabe wurde gemergt: Der gemergte Kopf wird zum neuen Stand von main (Werte genau dieses Kopfs). Ein ausdrücklich
   * genannter Kopf hat Vorrang; bei beobachteten Merges (ohne Kopf) gilt das jüngste Ergebnis der Aufgabe. Ohne Ergebnis oder ohne
   * Messwerte bleibt der Stand unverändert. Fehler nur warnen.
   */
  async onMerged(taskId: Id, projectId: Id, mergedHead?: string): Promise<void> {
    try {
      if (!this.enabled(projectId)) return;
      const last = mergedHead === undefined ? await this.deps.store.latestResult(taskId) : await this.deps.store.result(taskId, mergedHead);
      if (!last || last.measures.length === 0) return;
      await this.deps.store.addBaseline(projectId, { sha: last.head, at: this.deps.now().toISOString(), measures: last.measures });
    } catch (error) {
      this.deps.log.warn("Qualitäts-Scorecard: Stand von main konnte nicht gespeichert werden", { taskId, message: MESSAGE(error) });
    } finally {
      await this.forgetTask(taskId);
    }
  }

  /** Vergisst die gemerkten Plan-Flags der Aufgabe (nach Merge oder Archivieren), unabhängig vom Schalter. Fehler nur warnen. */
  async forgetTask(taskId: Id): Promise<void> {
    try {
      await this.deps.store.forgetPlanFlags(taskId);
    } catch (error) {
      this.deps.log.warn("Qualitäts-Scorecard: Plan-Flags konnten nicht aufgeräumt werden", { taskId, message: MESSAGE(error) });
    }
  }

  /** Kommentar im PR, je Kopf einmal (das Ergebnis liegt vor dem PR; deshalb bei der Abfrage des offenen PR). Fehler nur warnen. */
  async comment(task: Task, project: Project, prNumber: number): Promise<void> {
    if (!this.enabled(project.id)) return;
    try {
      const last = await this.deps.store.latestResult(task.id);
      if (!last || last.commented || last.checks.length === 0) return;
      const entry = this.deps.scm.get(project.scmPlugin);
      if (!entry) return;
      await this.deps.store.markCommented(task.id, last.head);
      await entry.scm.comment(project.repoUrl, prNumber, withMarker(commentText(last.head, last.checks, last.health), "quality", task.id));
    } catch (error) {
      this.deps.log.warn("Qualitäts-Scorecard: Kommentar im Pull Request fehlgeschlagen", { taskId: task.id, message: MESSAGE(error) });
    }
  }

  /** Für die Aufgabenseite: nur wenn die Scorecard an ist und ein Ergebnis vorliegt */
  async viewOf(taskId: Id, projectId: Id): Promise<QualityView | undefined> {
    if (!this.enabled(projectId)) return undefined;
    const last = await this.deps.store.latestResult(taskId);
    if (!last) return undefined;
    return { head: last.head, ...(last.health !== undefined ? { health: last.health } : {}), checks: last.checks };
  }

  /** Verlauf der letzten 30 Tage für die Projektseite */
  async projectHistory(projectId: Id): Promise<{ enabled: boolean; days: { date: string; health: number }[]; current?: number }> {
    if (!this.enabled(projectId)) return { enabled: false, days: [] };
    const days = await this.deps.store.history(projectId);
    const current = days.at(-1)?.health;
    return { enabled: true, days, ...(current !== undefined ? { current } : {}) };
  }
}

export type { StoredResult };
