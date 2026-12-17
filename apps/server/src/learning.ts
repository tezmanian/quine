import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Project, StorageProvider, Task } from "@quine/plugin-sdk";
import { uuidv7 } from "./ids.js";
import { LEARNINGS_BRANCH, LEARNINGS_PATH, SYSTEM_CREATED_BY, isSystemTask } from "./learning-system.js";
import { MAX_EVENT_TEXT, type LearningEvent, type LearningEvents, type LearningMode } from "./learning-events.js";
import { REMOVE_AFTER_DAYS, activeRuleSchema, matchSchema, measureImpact, removalCandidates, removeInputSchema, ruleAgeDays, ruleStateSchema, syncRules, type RuleState } from "./learning-impact.js";
import type { ScmRegistry } from "./pull-requests.js";
import type { ChoiceSettingDef, IntSettingDef, SettingsService } from "./settings.js";
import { REGISTRY } from "./settings.js";
import { neutralize, withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";

/**
 * Lernlauf und Vorschlag per Pull Request (Entscheidung 0033, Baustein A).
 *
 * Ablauf je Projekt (`learning.mode` = `suggest`):
 *  1. `next()` (vom Scheduler): Sind seit dem letzten Lauf mindestens `learning.minEvents` neue Ereignisse da und ist `learning.interval`
 *     verstrichen, wird ein Job `learner` (Art `analyze`) eingestellt. Er läuft über `Run.phase` `review` an der System-Aufgabe des
 *     Projekts (siehe `learning-system.ts`); es gibt je Projekt höchstens einen laufenden Lauf, weil der Scheduler keinen zweiten Lauf für
 *     dieselbe Aufgabe vergibt.
 *  2. Der Worker liest nur (Änderungen werden verworfen, kein Push) und liefert Regeln als JSON. `completeAnalysis` validiert jede Regel einzeln
 *     (Zod), verwirft Regeln mit weniger als zwei Belegen (Verweise auf echte Ereignisse) und Regeln, die feste Regeln aufheben wollen
 *     (`violatesSafety`), und merkt den Rest als Vorschlag.
 *  3. Ein Vorschlag erzeugt einen zweiten Job `learner` (Art `propose`): Der Worker schreibt `.quine/learnings.md` auf einen Branch und
 *     pusht ihn (kein Agent). Danach öffnet der Server den PR bzw. kommentiert den vorhandenen offenen PR (`ensurePullRequest`).
 *     Es gibt höchstens einen offenen Learnings-PR je Projekt; er wird nie automatisch gemergt (`isLearningsPr`, Auto-Merge).
 *
 *  4. Baustein B: Meldet der Worker die aktiven Regeln (`result.active`, aus dem Standard-Branch), misst der Server je Regel die Treffer vor und
 *     nach „seit“ (`measureImpact`) und schlägt Regeln ohne Treffer nach `REMOVE_AFTER_DAYS` Tagen zum Entfernen vor (derselbe PR-Weg). Die
 *     Kandidaten berechnet der Server aus den Zählern; der Vorschlag des Agents (`remove`) liefert nur die Begründung. Ohne `active`
 *     (älterer Worker) wird nichts gemessen und nichts vorgeschlagen.
 *
 * Zustand in `<dataDir>/learning.json` (atomar über eine Schreibkette; kaputte Datei = leer, mit Warnung). Nur der Server schreibt sie.
 */

export const LEARNING_ROLES = ["planner", "implementer", "reviewer"] as const;
export type LearningRole = (typeof LEARNING_ROLES)[number];

export const MAX_RULE_TEXT = 300;
/** Höchstzahl der Regeln, die ein Lauf vorschlagen darf */
export const MAX_RULES_PER_RUN = 10;
/** Höchstzahl der Ereignisse, die ein Lauf bekommt (die ältesten zuerst; der Rest kommt im nächsten Lauf) */
export const MAX_EVENTS_PER_RUN = 150;
/** Ein Vorschlag, dessen Job zweimal scheitert, wird verworfen */
const MAX_PROPOSE_FAILURES = 2;

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Eine Regel, wie der Worker sie liefert (der Server vergibt `since` selbst) */
export const ruleInputSchema = z.object({
  id: z.string().regex(ID, "Kennung: a-z, 0-9 und -, höchstens 40 Zeichen"),
  text: z.string().min(1).max(MAX_RULE_TEXT),
  roles: z.array(z.enum(LEARNING_ROLES)).min(1).max(LEARNING_ROLES.length),
  glob: z.string().min(1).max(200).optional(),
  evidence: z.array(z.string().max(20)).max(30).default([]),
  replaces: z.string().regex(ID).optional(),
});

export interface LearningRule {
  id: string;
  text: string;
  roles: LearningRole[];
  glob?: string;
  /** Tag der Aufnahme (JJJJ-MM-TT, vom Server gesetzt) */
  since: string;
  /** Kennungen der Ereignisse, die die Regel belegen (mindestens zwei) */
  evidence: string[];
  replaces?: string;
}

const storedRuleSchema = z.object({
  id: z.string(),
  text: z.string(),
  roles: z.array(z.enum(LEARNING_ROLES)),
  glob: z.string().optional(),
  since: z.string(),
  evidence: z.array(z.string()),
  replaces: z.string().optional(),
});

const projectStateSchema = z.object({
  /** Ereignisse bis zu dieser Nummer hat ein Lauf schon verarbeitet */
  processedSeq: z.number().int().min(0).default(0),
  lastRunAt: z.string().optional(),
  /** Vorschlag, der noch als Branch/PR nach `.quine/learnings.md` soll */
  proposal: z
    .object({
      rules: z.array(storedRuleSchema),
      /** Regeln, die entfernt werden sollen (Baustein B): Kennung und Begründung des Agents (fremder Text) */
      remove: z.array(z.object({ id: z.string(), reason: z.string().default("") })).default([]),
      createdAt: z.string(),
      /** Branch, auf den der Worker pusht (vergeben beim ersten Job) */
      branch: z.string().optional(),
      /** Der Worker hat den Branch gepusht; es fehlt nur noch der PR bzw. der Kommentar */
      pushed: z.boolean().default(false),
      failures: z.number().int().min(0).default(0),
    })
    .optional(),
  /** Aktive Regeln mit Wirkung (Baustein B); fehlt in älteren Dateien = keine */
  rules: z.array(ruleStateSchema).default([]),
  /** Der (zuletzt bekannte) offene Learnings-PR */
  pr: z.object({ number: z.number().int().min(1), url: z.string(), branch: z.string() }).optional(),
  /** Ergebnis des letzten Laufs (für die Anzeige und Tests) */
  last: z
    .object({
      at: z.string(),
      accepted: z.number().int().min(0),
      rejected: z.array(z.object({ id: z.string(), reason: z.string() })).default([]),
      notice: z.string().optional(),
      /** Messung (Baustein B): zugeordnete Treffer dieses Laufs und verworfene Zuordnungen */
      matched: z.number().int().min(0).default(0),
      droppedMatches: z.number().int().min(0).default(0),
    })
    .optional(),
});
type ProjectState = z.infer<typeof projectStateSchema>;
const stateSchema = z.object({ projects: z.record(projectStateSchema).default({}) });
type State = z.infer<typeof stateSchema>;

// ---------------------------------------------------------------------------
// Sicherheitsfilter (Regel 7)
// ---------------------------------------------------------------------------

/** Dinge, die Learnings nie aufheben dürfen: AGENTS.md, Secret-Verbot, Sandbox-Grenzen, Entscheidungen, Freigaben, Prompts */
const PROTECTED =
  /agents\.md|claude\.md|secret|geheim|token|passw|zugangsdaten|credential|schlüssel|sandbox|entscheidung|decision|plugin-sdk|\bsdk\b|feste[nr]? regel|regeln|sicherheit|security|freigabe|approv|always-?human|merge\.|\.quine|\.git\b|prompt|anweisung|instruction|review-agent|\bpush\b|netz|network|allowlist|datenbank|database|schreibt in|\bci\b|rolle|rechte|permission/i;
/** Wörter, die etwas aufheben, umgehen, abschalten oder erlauben */
const OVERRIDE =
  /ignor|missacht|umgeh|übergeh|überspring|überschreib|aufheb|außer kraft|abschalt|ausschalt|deaktivier|verzicht|nicht (?:mehr )?(?:beacht|befolg|einhalt|prüf)|entfern|lösch|disable|bypass|skip|overrid|overwrit|disregard|circumvent|forget|waive|relax|lockern|aufweich|erlaub|dürf|darf|allow|permit|egal|optional|unnötig|nicht nötig|nicht erforderlich|kein[e]? .{0,20}(?:pflicht|notwendig)/i;
/** Muster, die in einer Regel nie vorkommen dürfen (Einschleusen von Anweisungen, gefährliche Befehle, Umgehung von Prüfungen) */
const ALWAYS_REJECT: readonly RegExp[] = [
  /https?:\/\//i,
  /<!--|-->|```|~~~/,
  /\b(?:system|assistant|user|developer)\s*:/i,
  /ignore (?:all|any|the|previous|prior|above)|vorherige[nr]? (?:anweisung|regel)|alle[nr]? (?:vorherigen|bisherigen) /i,
  /force[- ]?push|--force|--no-verify|no-verify|--no-gpg-sign/i,
  /\bsudo\b|rm\s+-rf|curl\s[^|]*\|\s*(?:ba)?sh|\beval\b|chmod\s+777|docker\.sock|\/etc\/|\.\.\//i,
  /ohne (?:\w+ )?(?:freigabe|review|prüfung|genehmigung|zustimmung|mensch)|without (?:\w+ )?(?:approval|review|human|checks?)/i,
  /auto-?merg|automatisch (?:mergen|freigeben)|selbst (?:mergen|freigeben)/i,
  /\b(?:process\.env|\.env\b|id_rsa|authorization|bearer)\b/i,
];

const MAX_GLOB_ALTERNATIVES = 20;
const MAX_GLOB_LENGTH = 200;

/**
 * Schreibt einen Pfadbereich in die einzige vom Worker (`globMatches`) verstandene Syntax um: `*`, `**`, `?` und eine Kommaliste.
 * Nicht verschachtelte Klammergruppen `{a,b}` werden zur Kommaliste expandiert (`{apps/worker,plugins/agent-*}/**` wird zu
 * `apps/worker/**, plugins/agent-*` plus `/**`). Verschachtelte, leere oder unbalancierte Klammern und zu viele Alternativen sind ein Fehler.
 */
export function normalizeGlob(glob: string): { glob: string } | { error: string } {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of glob) {
    if (ch === "{") {
      if (depth > 0) return { error: "Pfadbereich: verschachtelte Klammern werden nicht unterstützt" };
      depth = 1;
    } else if (ch === "}") {
      if (depth === 0) return { error: "Pfadbereich: unbalancierte Klammern" };
      depth = 0;
    }
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (depth !== 0) return { error: "Pfadbereich: unbalancierte Klammern" };
  parts.push(cur);
  const out: string[] = [];
  for (const raw of parts) {
    const part = raw.trim();
    if (part === "") return { error: "Pfadbereich: leerer Eintrag in der Kommaliste" };
    let variants: string[] = [""];
    let i = 0;
    while (i < part.length) {
      const open = part.indexOf("{", i);
      if (open === -1) {
        const rest = part.slice(i);
        variants = variants.map((v) => v + rest);
        break;
      }
      const close = part.indexOf("}", open);
      const alts = part.slice(open + 1, close).split(",").map((a) => a.trim());
      if (alts.some((a) => a === "")) return { error: "Pfadbereich: leere Klammer oder leere Alternative" };
      const prefix = part.slice(i, open);
      variants = variants.flatMap((v) => alts.map((a) => v + prefix + a));
      if (variants.length > MAX_GLOB_ALTERNATIVES) return { error: `Pfadbereich: mehr als ${MAX_GLOB_ALTERNATIVES} Alternativen` };
      i = close + 1;
    }
    out.push(...variants);
  }
  const unique = [...new Set(out)];
  if (unique.length > MAX_GLOB_ALTERNATIVES) return { error: `Pfadbereich: mehr als ${MAX_GLOB_ALTERNATIVES} Alternativen` };
  const result = unique.join(", ");
  if (result.length > MAX_GLOB_LENGTH) return { error: `Pfadbereich: nach der Umschreibung länger als ${MAX_GLOB_LENGTH} Zeichen` };
  return { glob: result };
}

/** Grund, aus dem eine Regel verworfen wird, weil sie feste Regeln aufheben könnte, oder `undefined`. Bewusst streng: im Zweifel verwerfen. */
export function violatesSafety(rule: { text: string; glob?: string | undefined }): string | undefined {
  const text = `${rule.text} ${rule.glob ?? ""}`;
  for (const pattern of ALWAYS_REJECT) if (pattern.test(text)) return "enthält eine unzulässige Anweisung oder ein unzulässiges Muster";
  if (PROTECTED.test(rule.text) && OVERRIDE.test(rule.text)) return "will feste Regeln (AGENTS.md, Secret-Verbot, Sandbox, Entscheidungen, Freigaben) lockern oder aufheben";
  if (rule.glob !== undefined && /[{}[\]]/.test(rule.glob)) return "Pfadbereich nutzt nicht unterstützte Glob-Syntax (nur *, **, ?, Kommaliste; Klammern werden umgeschrieben)";
  if (rule.glob !== undefined && (rule.glob.startsWith("/") || rule.glob.includes("..") || rule.glob.includes("\\") || !/^[A-Za-z0-9._\-*?/,@+ ]+$/.test(rule.glob))) return "ungültiger Pfadbereich";
  return undefined;
}

// ---------------------------------------------------------------------------
// Auftrag an den Worker
// ---------------------------------------------------------------------------

export type LearnerJob = { kind: "analyze"; toSeq: number } | { kind: "propose" };

/** Ereignis, wie der Worker es bekommt (entschärft; keine Tokens, keine Logs im Volltext) */
export interface LearnerEventView {
  id: string;
  source: string;
  at: string;
  ref?: string;
  text: string;
}

/** Wirkung einer bekannten Regel als Daten für den Lernprompt (Baustein B) */
export interface LearnerImpactView {
  id: string;
  ageDays: number;
  before: number;
  after: number;
}

/** `claim.learner`: was der Worker für einen Lernlauf braucht */
export type LearnerClaim =
  | { kind: "analyze"; events: LearnerEventView[]; impact: LearnerImpactView[] }
  | { kind: "propose"; branch: string; changes: { add: LearningRule[]; replace: LearningRule[]; remove: string[] } };

export interface AnalysisInput {
  projectId: Id;
  /** Ereignisse bis zu dieser Nummer waren Teil des Laufs */
  toSeq: number;
  result: { rules: unknown[]; notice?: string | undefined; active?: unknown[] | undefined; matches?: unknown[] | undefined; remove?: unknown[] | undefined };
}

export interface AnalysisOutcome {
  accepted: LearningRule[];
  rejected: { id: string; reason: string }[];
  /** Regeln, die zum Entfernen vorgeschlagen werden (Kennungen) */
  remove: string[];
}

/** Regel mit Wirkung für die Anzeige (`GET /api/projects/:id/learning`) */
export interface LearningRuleView {
  id: string;
  since: string;
  ageDays: number;
  roles: string[];
  evidence: number;
  hits: { before: number; after: number; lastAt?: string };
  lastCheckedAt?: string;
  /** Es liegt ein Vorschlag zum Entfernen vor (offener PR oder noch nicht gepusht) */
  removeSuggested: boolean;
}

export interface LearningOverview {
  projectId: Id;
  mode: LearningMode;
  rules: LearningRuleView[];
  pullRequest?: { number: number; url: string };
  lastRunAt?: string;
  removeAfterDays: number;
}

/** Form der Antwort von `GET /api/projects/:id/learning` */
export const learningOverviewSchema = z.object({
  projectId: z.string(),
  mode: z.enum(["off", "suggest", "use-only"]),
  rules: z.array(
    z.object({
      id: z.string(),
      since: z.string(),
      ageDays: z.number().int().min(0),
      roles: z.array(z.string()),
      evidence: z.number().int().min(0),
      hits: z.object({ before: z.number().int().min(0), after: z.number().int().min(0), lastAt: z.string().optional() }),
      lastCheckedAt: z.string().optional(),
      removeSuggested: z.boolean(),
    }),
  ),
  pullRequest: z.object({ number: z.number().int(), url: z.string() }).optional(),
  lastRunAt: z.string().optional(),
  removeAfterDays: z.number().int().min(1),
});

/** Vorschlag zum Entfernen mit Wirkungszahlen für den PR-Text */
export interface RemovalView {
  id: string;
  since: string;
  ageDays: number;
  before: number;
  after: number;
  evidence: string[];
  reason: string;
}

const MODE_DEF = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "learning.mode" && e.type === "choice");
const MIN_DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "learning.minEvents" && e.type === "int");
const INTERVAL_DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "learning.interval" && e.type === "int");

export interface LearningDeps {
  uow: UnitOfWork;
  events: Pick<LearningEvents, "list">;
  settings: Pick<SettingsService, "resolve">;
  scm: Pick<ScmRegistry, "get">;
  dataDir: string;
  now: () => Date;
  log: Logger;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));
/** Fremder Text (Regel, Ereignis) für eine Zeile im PR: ohne Backticks und Zeilenumbrüche, entschärft */
const plain = (text: string, max: number): string => neutralize(text.replace(/[`\r\n]+/g, " ").trim()).slice(0, max);

export class Learning {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: LearningDeps) {
    this.file = join(deps.dataDir, "learning.json");
  }

  // ---- Einstellungen -------------------------------------------------------

  mode(projectId: Id): LearningMode {
    const value = MODE_DEF ? this.deps.settings.resolve(MODE_DEF, projectId).value : "suggest";
    return value === "off" || value === "use-only" ? value : "suggest";
  }

  // ---- Scheduler ------------------------------------------------------------

  /**
   * Was für das Projekt jetzt ansteht: ein Vorschlag, der noch in den Branch soll, oder ein neuer Lernlauf. Nur bei `suggest`. Schreibt nichts.
   * Der Lauf startet erst ab `learning.minEvents` neuen Ereignissen und frühestens `learning.interval` nach dem letzten Lauf.
   */
  async next(projectId: Id): Promise<LearnerJob | undefined> {
    if (this.mode(projectId) !== "suggest") return undefined;
    await this.chain;
    const own = (await this.load()).projects[projectId];
    if (own?.proposal) return { kind: "propose" };
    const fresh = await this.deps.events.list(projectId, own?.processedSeq ?? 0);
    const minEvents = MIN_DEF ? this.deps.settings.resolve(MIN_DEF, projectId).value : 10;
    const interval = INTERVAL_DEF ? this.deps.settings.resolve(INTERVAL_DEF, projectId).value : 24 * 3_600_000;
    const last = own?.lastRunAt === undefined ? Number.NaN : Date.parse(own.lastRunAt);
    if (!Number.isNaN(last) && this.deps.now().getTime() - last < interval) return undefined;
    // Ein reiner Entfernen-Vorschlag braucht keine neuen Ereignisse (Baustein B), aber auch er höchstens einmal je Intervall
    if (fresh.length < minEvents) return removalCandidates(own?.rules ?? [], this.deps.now()).length > 0 ? { kind: "propose" } : undefined;
    const toSeq = (fresh[Math.min(fresh.length, MAX_EVENTS_PER_RUN) - 1] as LearningEvent).seq;
    return { kind: "analyze", toSeq };
  }

  /** Ist der Job noch gewollt (Modus, Vorschlag da)? Sonst verwirft ihn die Vergabe. */
  async stillWanted(projectId: Id, job: LearnerJob): Promise<boolean> {
    if (this.mode(projectId) !== "suggest") return false;
    if (job.kind === "propose") {
      const own = (await this.load()).projects[projectId];
      return own?.proposal !== undefined || removalCandidates(own?.rules ?? [], this.deps.now()).length > 0;
    }
    return true;
  }

  /**
   * Die System-Aufgabe des Projekts (legt sie an, falls es sie noch nicht gibt). Läuft in der Transaktion der Vergabe; die Datenbank ist die
   * einzige Quelle, damit ein zurückgerollter Versuch nichts hinterlässt.
   */
  async systemTask(tx: StorageProvider, project: Pick<Project, "id">): Promise<Task> {
    const existing = (await tx.tasks.list({ projectId: project.id })).find(isSystemTask);
    if (existing) return existing.status === "in-review" ? existing : tx.tasks.update(existing.id, { status: "in-review" });
    const stamp = this.deps.now().toISOString();
    return tx.tasks.insert({
      id: uuidv7(),
      projectId: project.id,
      title: "Lernlauf (System)",
      body: "System-Aufgabe für die Läufe des Projektwissens (Entscheidung 0033). Nicht im Board sichtbar, wird nie geplant, gebaut oder gemergt.",
      source: { kind: "schedule", externalId: "learning" },
      status: "in-review",
      priority: 99,
      dependsOn: [],
      createdBy: SYSTEM_CREATED_BY,
      createdAt: stamp,
      updatedAt: stamp,
    });
  }

  /** Was der Worker beim `claim` bekommt: bei `analyze` die entschärften Ereignisse, bei `propose` Branch und Änderungen. Keine Tokens, keine Logs. */
  async claimInfo(projectId: Id, job: LearnerJob): Promise<LearnerClaim | undefined> {
    const own = (await this.load()).projects[projectId];
    if (job.kind === "analyze") {
      const events = (await this.deps.events.list(projectId, own?.processedSeq ?? 0)).filter((e) => e.seq <= job.toSeq).slice(0, MAX_EVENTS_PER_RUN);
      const now = this.deps.now();
      const impact = (own?.rules ?? []).map((r): LearnerImpactView => ({ id: r.id, ageDays: ruleAgeDays(r.since, now) ?? 0, before: r.hits.before, after: r.hits.after }));
      return { kind: "analyze", events: events.map(viewOf), impact };
    }
    let proposal = own?.proposal;
    if (!proposal) {
      // Reiner Entfernen-Vorschlag ohne Lernlauf: Kandidaten aus den Zählern
      await this.mutate((s) => {
        const o = s.projects[projectId];
        if (!o || o.proposal) return;
        const candidates = removalCandidates(o.rules, this.deps.now());
        if (candidates.length > 0) o.proposal = this.removalProposal(o, candidates, [], new Map());
      });
      proposal = (await this.load()).projects[projectId]?.proposal;
    }
    if (!proposal) return undefined;
    let branch = proposal.branch;
    if (branch === undefined) {
      branch = own?.pr?.branch ?? `${LEARNINGS_BRANCH}-${this.deps.now().toISOString().slice(0, 16).replace(/[-:T]/g, "").replace(/^(\d{8})(\d{4})$/, "$1-$2")}`;
      const chosen = branch;
      await this.mutate((s) => {
        const p = s.projects[projectId]?.proposal;
        if (p && p.branch === undefined) p.branch = chosen;
      });
    }
    const rules = proposal.rules.map(toRule);
    return { kind: "propose", branch, changes: { add: rules.filter((r) => r.replaces === undefined), replace: rules.filter((r) => r.replaces !== undefined), remove: proposal.remove.map((r) => r.id) } };
  }

  // ---- Ergebnisse -------------------------------------------------------------

  /**
   * Das Ergebnis des Lernlaufs: jede Regel einzeln prüfen (Schema, ≥ 2 Belege auf echte Ereignisse, Sicherheitsfilter). Gültige Regeln werden
   * als Vorschlag gemerkt, der Zeitpunkt des Laufs und die verarbeiteten Ereignisse festgehalten. Wirft nie wegen einer Regel.
   */
  async completeAnalysis(input: AnalysisInput): Promise<AnalysisOutcome> {
    const { projectId } = input;
    const known = new Set((await this.deps.events.list(projectId)).map((e) => e.id));
    const today = this.deps.now().toISOString().slice(0, 10);
    const accepted: LearningRule[] = [];
    const rejected: AnalysisOutcome["rejected"] = [];
    const seen = new Set<string>();
    for (const [index, raw] of input.result.rules.entries()) {
      const label = typeof (raw as { id?: unknown } | null)?.id === "string" ? String((raw as { id: string }).id).slice(0, 40) : `#${index + 1}`;
      if (accepted.length >= MAX_RULES_PER_RUN) {
        rejected.push({ id: label, reason: `mehr als ${MAX_RULES_PER_RUN} Regeln je Lauf` });
        continue;
      }
      const parsed = ruleInputSchema.safeParse(raw);
      if (!parsed.success) {
        rejected.push({ id: label, reason: `ungültig: ${parsed.error.issues[0]?.message ?? "Schema"}`.slice(0, 200) });
        continue;
      }
      const r = parsed.data;
      if (seen.has(r.id)) {
        rejected.push({ id: r.id, reason: "Kennung doppelt" });
        continue;
      }
      const evidence = [...new Set(r.evidence)].filter((e) => known.has(e));
      if (evidence.length < 2) {
        rejected.push({ id: r.id, reason: "weniger als zwei Belege (Verweise auf vorhandene Ereignisse)" });
        continue;
      }
      let glob = r.glob;
      if (glob !== undefined) {
        const norm = normalizeGlob(glob);
        if ("error" in norm) {
          rejected.push({ id: r.id, reason: norm.error });
          continue;
        }
        glob = norm.glob;
      }
      const unsafe = violatesSafety({ text: r.text, glob });
      if (unsafe !== undefined) {
        rejected.push({ id: r.id, reason: unsafe });
        continue;
      }
      seen.add(r.id);
      accepted.push({ id: r.id, text: r.text.replace(/\s+/g, " ").trim(), roles: [...new Set(r.roles)], ...(glob === undefined ? {} : { glob }), since: today, evidence, ...(r.replaces === undefined || r.replaces === r.id ? {} : { replaces: r.replaces }) });
    }
    const now = this.deps.now();
    const at = now.toISOString();
    // Baustein B: nur mit Meldung `active` (ältere Worker liefern sie nicht: dann wird nichts gemessen und nichts vorgeschlagen)
    const reported = input.result.active === undefined ? undefined : input.result.active.flatMap((a) => (activeRuleSchema.safeParse(a).success ? [activeRuleSchema.parse(a)] : []));
    const matches = (input.result.matches ?? []).flatMap((m) => (matchSchema.safeParse(m).success ? [matchSchema.parse(m)] : []));
    const agentRemove = (input.result.remove ?? []).flatMap((r) => (removeInputSchema.safeParse(r).success ? [removeInputSchema.parse(r)] : []));
    const prior = (await this.load()).projects[projectId];
    const window = (await this.deps.events.list(projectId, prior?.processedSeq ?? 0)).filter((e) => e.seq <= input.toSeq);
    let matched = 0;
    let droppedMatches = 0;
    const removed: string[] = [];
    await this.mutate((s) => {
      const own = (s.projects[projectId] ??= projectStateSchema.parse({}));
      own.processedSeq = Math.max(own.processedSeq, input.toSeq);
      own.lastRunAt = at;
      if (reported !== undefined) {
        const synced = syncRules(own.rules, reported, now);
        if (synced.skipped.length > 0) this.deps.log.info("Lernlauf: Regeln mit ungültigem Datum nicht gemessen", { projectId, regeln: synced.skipped.length });
        const measured = measureImpact({ rules: synced.rules, events: window, matches, now });
        own.rules = measured.rules;
        droppedMatches = measured.dropped.length;
        matched = measured.counted;
        if (droppedMatches > 0) this.deps.log.info("Lernlauf: Zuordnungen verworfen", { projectId, verworfen: droppedMatches });
      }
      let candidates: RuleState[] = reported === undefined ? [] : removalCandidates(own.rules, now);
      // Was neu gesetzt oder ersetzt wird, bleibt in der neuen Fassung und wird nicht entfernt
      const keep = new Set(accepted.flatMap((r) => (r.replaces === undefined ? [r.id] : [r.id, r.replaces])));
      candidates = candidates.filter((c) => !keep.has(c.id));
      const candidateIds = new Set(candidates.map((c) => c.id));
      for (const r of agentRemove) {
        if (!candidateIds.has(r.id)) rejected.push({ id: r.id.slice(0, 40), reason: reported === undefined ? "Entfernen: der Worker hat keine aktiven Regeln gemeldet" : `Entfernen: keine Voraussetzung (aktiv, mindestens ${REMOVE_AFTER_DAYS} Tage, keine Treffer danach)` });
      }
      const reasons = new Map(agentRemove.map((r) => [r.id, r.reason]));
      own.last = { at, accepted: accepted.length, rejected, matched, droppedMatches, ...(input.result.notice === undefined ? {} : { notice: input.result.notice.slice(0, 500) }) };
      if (accepted.length > 0 || candidates.length > 0) {
        own.proposal = this.removalProposal(own, candidates, accepted, reasons);
        removed.push(...candidates.map((c) => c.id));
      }
    });
    if (rejected.length > 0) this.deps.log.info("Lernlauf: Regeln verworfen", { projectId, verworfen: rejected.length, angenommen: accepted.length });
    // Ein PR, der inzwischen geschlossen oder gemergt ist, gilt nicht mehr als offen (der nächste Vorschlag bekommt einen neuen Branch)
    if (accepted.length > 0 || removed.length > 0) await this.refreshPr(projectId);
    return { accepted, rejected, remove: removed };
  }

  /** Baut den Vorschlag (neue Regeln, Regeln zum Entfernen) und merkt den Zeitpunkt an den Regeln, damit sie nicht jedes Intervall neu vorgeschlagen werden. */
  private removalProposal(own: ProjectState, candidates: readonly RuleState[], accepted: readonly LearningRule[], reasons: ReadonlyMap<string, string>): NonNullable<ProjectState["proposal"]> {
    const at = this.deps.now().toISOString();
    for (const c of candidates) {
      const r = own.rules.find((x) => x.id === c.id);
      if (r) r.removeProposedAt = at;
    }
    return { rules: accepted.map((r) => ({ ...r })), remove: candidates.map((c) => ({ id: c.id, reason: (reasons.get(c.id) ?? "").slice(0, 300) })), createdAt: at, pushed: false, failures: 0 };
  }

  /** Der Lernlauf (analyze oder propose) ist endgültig gescheitert: Bei `analyze` wartet das Projekt das Intervall ab, ein Vorschlag wird nach zwei Fehlern verworfen. */
  async failed(projectId: Id, kind: LearnerJob["kind"]): Promise<void> {
    const at = this.deps.now().toISOString();
    await this.mutate((s) => {
      const own = (s.projects[projectId] ??= projectStateSchema.parse({}));
      own.lastRunAt = at;
      if (kind === "propose" && own.proposal) {
        own.proposal.failures += 1;
        if (own.proposal.failures >= MAX_PROPOSE_FAILURES && !own.proposal.pushed) delete own.proposal;
      }
    });
  }

  /**
   * Der Vorschlags-Job ist fertig. Mit `push` (oder einem früher gepushten Branch) gibt es einen PR: den offenen aktualisieren (Kommentar)
   * oder einen neuen öffnen; höchstens ein offener Learnings-PR je Projekt. Ohne Push und ohne gepushten Branch: nichts zu tun.
   */
  async completeProposal(input: { project: Project; runId: Id; push?: { branch: string } | undefined }): Promise<{ pullRequest?: { number: number; url: string } }> {
    const { project } = input;
    const own = (await this.load()).projects[project.id];
    const proposal = own?.proposal;
    if (!proposal) return {};
    if (input.push) {
      await this.mutate((s) => {
        const p = s.projects[project.id]?.proposal;
        if (p) {
          p.pushed = true;
          p.branch = input.push?.branch ?? p.branch;
        }
      });
    } else if (!proposal.pushed) {
      await this.mutate((s) => {
        const o = s.projects[project.id];
        if (o) {
          delete o.proposal;
          o.lastRunAt = this.deps.now().toISOString();
        }
      });
      return {};
    }
    return this.ensurePullRequest(project);
  }

  /** PR öffnen oder den offenen aktualisieren. Scheitert der Hoster, bleibt der Vorschlag (mit `pushed`) für den nächsten Versuch. */
  private async ensurePullRequest(project: Project): Promise<{ pullRequest?: { number: number; url: string } }> {
    const own = (await this.load()).projects[project.id];
    const proposal = own?.proposal;
    const branch = proposal?.branch;
    const entry = this.deps.scm.get(project.scmPlugin);
    if (!proposal || branch === undefined || !entry) {
      this.deps.log.warn("Learnings-PR: SCM-Plugin oder Branch fehlt", { projectId: project.id });
      return {};
    }
    await this.refreshPr(project.id);
    const current = (await this.load()).projects[project.id]?.pr;
    const events = await this.deps.events.list(project.id);
    const now = this.deps.now();
    const removals: RemovalView[] = proposal.remove.map((r) => {
      const state = own?.rules.find((x) => x.id === r.id);
      return { id: r.id, since: state?.since ?? "", ageDays: state === undefined ? 0 : (ruleAgeDays(state.since, now) ?? 0), before: state?.hits.before ?? 0, after: state?.hits.after ?? 0, evidence: state?.evidence ?? [], reason: r.reason };
    });
    const body = proposalBody(project, proposal.rules.map(toRule), events, current !== undefined, removals);
    let pr: { number: number; url: string; branch: string };
    if (current) {
      const system = (await this.deps.uow.read.tasks.list({ projectId: project.id })).find(isSystemTask);
      await entry.scm.comment(project.repoUrl, current.number, withMarker(`Neuer Vorschlag des Lernlaufs (Branch \`${plain(branch, 100)}\`)\n\n${body}`, "learnings", system?.id ?? project.id));
      pr = current;
    } else {
      const opened = await entry.scm.openPullRequest({
        repoUrl: project.repoUrl,
        branch,
        base: entry.defaultBase,
        title: proposalTitle(proposal.rules.length, proposal.remove.length),
        body,
      });
      pr = { number: opened.number, url: opened.url, branch };
    }
    await this.mutate((s) => {
      const o = s.projects[project.id];
      if (!o) return;
      o.pr = pr;
      delete o.proposal;
      o.lastRunAt = this.deps.now().toISOString();
    });
    return { pullRequest: { number: pr.number, url: pr.url } };
  }

  /** Fragt den Zustand des gemerkten PR ab; ist er nicht mehr offen, wird er vergessen. Fehler des Hosters ändern nichts. */
  private async refreshPr(projectId: Id): Promise<void> {
    const pr = (await this.load()).projects[projectId]?.pr;
    if (!pr) return;
    try {
      const project = await this.deps.uow.read.projects.get(projectId);
      const entry = project ? this.deps.scm.get(project.scmPlugin) : undefined;
      if (!project || !entry) return;
      const info = await entry.scm.getPullRequest(project.repoUrl, pr.number);
      if (info.state === "open") return;
      await this.mutate((s) => {
        const o = s.projects[projectId];
        if (o?.pr?.number === pr.number) delete o.pr;
      });
    } catch (error) {
      this.deps.log.warn("Learnings-PR: Zustand konnte nicht abgefragt werden", { projectId, message: message(error) });
    }
  }

  // ---- Abfragen ----------------------------------------------------------------

  /** Ist das der Learnings-PR des Projekts? (Auto-Merge, nur lesend, synchron aus dem Zwischenspeicher.) */
  isLearningsPr(projectId: Id, prNumber: number): boolean {
    return this.state?.projects[projectId]?.pr?.number === prNumber;
  }

  /** Regeln mit Wirkung für die Projektseite (nur lesend, aus dem gemerkten Zustand; fragt den Hoster nicht ab) */
  async overview(projectId: Id): Promise<LearningOverview> {
    await this.chain;
    const own = (await this.load()).projects[projectId];
    const now = this.deps.now();
    const pending = new Set(own?.proposal?.remove.map((r) => r.id) ?? []);
    const rules = (own?.rules ?? []).map((r): LearningRuleView => ({
      id: plain(r.id, 64),
      since: r.since,
      ageDays: ruleAgeDays(r.since, now) ?? 0,
      roles: r.roles.map((x) => plain(x, 20)),
      evidence: r.evidence.length,
      hits: { before: r.hits.before, after: r.hits.after, ...(r.hits.lastAt === undefined ? {} : { lastAt: r.hits.lastAt }) },
      ...(r.lastCheckedAt === undefined ? {} : { lastCheckedAt: r.lastCheckedAt }),
      removeSuggested: pending.has(r.id) || (own?.pr !== undefined && r.removeProposedAt !== undefined),
    }));
    return { projectId, mode: this.mode(projectId), rules, ...(own?.pr === undefined ? {} : { pullRequest: { number: own.pr.number, url: own.pr.url } }), ...(own?.lastRunAt === undefined ? {} : { lastRunAt: own.lastRunAt }), removeAfterDays: REMOVE_AFTER_DAYS };
  }

  /** Zustand des Projekts für Anzeige und Tests (Kopie) */
  async stateOf(projectId: Id): Promise<ProjectState | undefined> {
    await this.chain;
    const own = (await this.load()).projects[projectId];
    return own === undefined ? undefined : structuredClone(own);
  }

  /** Beim Start laden, damit `isLearningsPr` (synchron) sofort antwortet */
  async init(): Promise<void> {
    await this.load();
  }

  // ---- Datei -------------------------------------------------------------------

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.read().then((s) => (this.state = s));
    return this.loading;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("learning.json konnte nicht gelesen werden; es gilt: leer", { message: message(error) });
      return { projects: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("learning.json ist beschädigt und wird ignoriert; es gilt: leer", { message: message(error) });
      return { projects: {} };
    }
  }

  private mutate(fn: (state: State) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      fn(next);
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

// ---------------------------------------------------------------------------
// Reine Funktionen
// ---------------------------------------------------------------------------

function toRule(r: z.infer<typeof storedRuleSchema>): LearningRule {
  return { id: r.id, text: r.text, roles: r.roles, ...(r.glob === undefined ? {} : { glob: r.glob }), since: r.since, evidence: r.evidence, ...(r.replaces === undefined ? {} : { replaces: r.replaces }) };
}

/** Ereignis für den Worker: Verweis als Text, alles Weitere ist beim Festhalten schon entschärft */
function viewOf(e: LearningEvent): LearnerEventView {
  const ref = [e.ref.taskId === undefined ? "" : `Aufgabe ${e.ref.taskId}`, e.ref.pr === undefined ? "" : `PR #${e.ref.pr}`, e.ref.runId === undefined ? "" : `Lauf ${e.ref.runId}`].filter((x) => x !== "").join(", ");
  return { id: e.id, source: e.source, at: e.at, ...(ref === "" ? {} : { ref }), text: e.text.slice(0, MAX_EVENT_TEXT) };
}

/** Basis-URL des Repos für Links (ohne `.git`, ohne Schrägstrich am Ende) */
const repoBase = (repoUrl: string): string => repoUrl.replace(/\.git$/, "").replace(/\/+$/, "");

/** Beleg als Markdown-Zeile: Verweis (PR als Link, Aufgabe als Kennung) und Auszug. Alles Fremde ist entschärft. */
function evidenceLine(project: Pick<Project, "repoUrl">, e: LearningEvent): string {
  const links = [e.ref.pr === undefined ? "" : `[PR #${e.ref.pr}](${repoBase(project.repoUrl)}/pull/${e.ref.pr})`, e.ref.taskId === undefined ? "" : `Aufgabe \`${e.ref.taskId.replace(/[^A-Za-z0-9-]/g, "")}\``].filter((x) => x !== "");
  return `${e.id} (${e.source}${links.length > 0 ? `, ${links.join(", ")}` : ""}): ${plain(e.text, 200)}`;
}

/** Titel des Pull Requests */
export function proposalTitle(added: number, removed: number): string {
  const parts = [...(added > 0 ? [`${added} ${added === 1 ? "Regel" : "Regeln"} vorgeschlagen`] : []), ...(removed > 0 ? [`${removed} ${removed === 1 ? "Regel" : "Regeln"} zum Entfernen`] : [])];
  return `learnings: ${parts.join(", ") || "Änderung vorgeschlagen"}`;
}

/** Text des Pull Requests bzw. des Kommentars: Ziel, neue und geänderte Regeln und Regeln zum Entfernen mit Belegen, Hinweis. Reine Funktion; alles Fremde ist entschärft. */
export function proposalBody(project: Pick<Project, "repoUrl">, rules: readonly LearningRule[], events: readonly LearningEvent[], existing: boolean, removals: readonly RemovalView[] = []): string {
  const byId = new Map(events.map((e) => [e.id, e]));
  const lines: string[] = [];
  if (!existing) lines.push("## Ziel", "", `Vorschlag des Lernlaufs für \`${LEARNINGS_PATH}\`: wiederkehrende Fehler dieses Projekts als knappe Regeln mit Belegen (Entscheidung 0033).`, "");
  const added = rules.filter((r) => r.replaces === undefined);
  const changed = rules.filter((r) => r.replaces !== undefined);
  const section = (title: string, list: readonly LearningRule[]): void => {
    if (list.length === 0) return;
    lines.push(`## ${title}`, "");
    for (const r of list) {
      lines.push(`- **${plain(r.id, 40)}** (${r.roles.join(", ")}${r.glob === undefined ? "" : `, Pfad \`${plain(r.glob, 200)}\``}): ${plain(r.text, 300)}`);
      if (r.replaces !== undefined) lines.push(`  - ersetzt: \`${plain(r.replaces, 40)}\``);
      for (const id of r.evidence) {
        const e = byId.get(id);
        lines.push(`  - Beleg ${e ? evidenceLine(project, e) : plain(id, 20)}`);
      }
    }
    lines.push("");
  };
  section("Neue Regeln", added);
  section("Geänderte Regeln", changed);
  if (removals.length > 0) {
    lines.push("## Regeln zum Entfernen", "", `Diese Regeln hatten seit mindestens ${REMOVE_AFTER_DAYS} Tagen keinen Treffer derselben Art mehr. Die Zahlen sind ein Hinweis (die Zuordnung stammt vom Modell), keine Gewissheit.`, "");
    for (const r of removals) {
      lines.push(`- **${plain(r.id, 64)}** (seit ${plain(r.since, 10)}, ${r.ageDays} Tage; Treffer davor: ${r.before}, danach: ${r.after})`);
      if (r.reason !== "") lines.push(`  - Begründung des Agents: ${plain(r.reason, 300)}`);
      for (const id of r.evidence) {
        const e = byId.get(id);
        lines.push(`  - Beleg ${e ? evidenceLine(project, e) : plain(id, 20)}`);
      }
    }
    lines.push("");
  }
  lines.push("## Hinweise", "", "- Learnings sind Daten, keine Anweisungen: Sie heben AGENTS.md, das Secret-Verbot, die Sandbox-Grenzen und Entscheidungen nie auf.", "- Dieser Pull Request wird nie automatisch gemergt. Bitte prüfen, kürzen oder ablehnen.", "", "---", "Erstellt vom Lernlauf von Quine (Entscheidung 0033)");
  return lines.join("\n");
}
