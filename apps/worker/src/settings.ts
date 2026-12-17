import { randomBytes } from "node:crypto";
import type { Logger } from "@quine/plugin-sdk";
import type { NetCheckResult } from "./net-check.js";
import type { DiskReport } from "./disk.js";
import type { HostReport } from "./host-stats.js";
import type { SweepStats } from "./janitor.js";
import type { RunningJobInfo, ServerApi } from "./api.js";
import { DEFAULT_PATTERN_MODE, parsePatternMode, type SecretPatternMode } from "./secrets.js";
import { parseArtifactGlobs } from "./artifacts.js";
import { DEFAULT_PREVIEW, parsePreviewSettings, type PreviewSettings } from "./preview.js";
import { DEFAULT_QUALITY, parseQuality, type QualitySettings } from "./scorecard.js";

/**
 * Einstellungen der Web-UI beim Worker (Entscheidung 0019, Baustein B).
 *
 * Der Server kennt nur die in der UI gesetzten Werte. Die Kapazität (`worker.concurrency`) gilt je Worker: Der Server antwortet mit dem Wert für die gemeldete Kennung (`QUINE_WORKER_ID`, sonst zufällig). Den wirksamen Wert bildet der Worker selbst:
 * UI-Wert (vom Server) > eigene Umgebung/Datei (`QUINE_WORKER_CONCURRENCY`, `timeoutMs` aus `worker-plugins.json`) > Standard.
 * Er fragt alle 60 s und vor jedem `claim` (`POST /worker/settings`, meldet dabei seine wirksamen Werte) und behält bei einem
 * Fehler den letzten bekannten Stand.
 */

export type SettingSource = "env" | "file" | "default";

/** Zulässige Kennung eines Workers (wie die Regel des Servers) */
export const WORKER_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/** Standard von `agent.timeoutMs`: 2 Stunden */
export const DEFAULT_AGENT_TIMEOUT_MS = 2 * 60 * 60_000;
/** Standard von `snapshot.intervalMs`: 10 Minuten */
export const DEFAULT_SNAPSHOT_INTERVAL_MS = 10 * 60_000;
export const SETTINGS_POLL_MS = 60_000;
/** Obergrenze von `worker.concurrency` in der UI; so viele Plätze legt der Worker höchstens an (Umgebung darf mehr verlangen) */
export const MAX_UI_CONCURRENCY = 8;

/** Prüfungen vor dem Push (`checks.*`, je Projekt) */
export type ChecksMode = "off" | "agent" | "enforce";
export interface ChecksSettings {
  mode: ChecksMode;
  command: string;
  maxRounds: number;
  /** Zeitgrenze eines Prüflaufs in ms (die UI-Einstellung `checks.timeoutMinutes` in Minuten) */
  timeoutMs: number;
}
export const MAX_CHECKS_COMMAND_LENGTH = 1000;
export const DEFAULT_CHECKS: ChecksSettings = { mode: "agent", command: "", maxRounds: 1, timeoutMs: 20 * 60_000 };

/** Werte der Projekte prüfen (Grenzen wie im Register des Servers); Ungültiges wird zum Standard, ein ungültiger Modus zu `agent`. */
export function parseChecks(values: Record<string, unknown>): ChecksSettings {
  const mode = values["checks.mode"];
  const command = values["checks.command"];
  const rounds = values["checks.maxRounds"];
  const minutes = values["checks.timeoutMinutes"];
  return {
    mode: mode === "off" || mode === "agent" || mode === "enforce" ? mode : DEFAULT_CHECKS.mode,
    command: typeof command === "string" && command.length <= MAX_CHECKS_COMMAND_LENGTH ? command : DEFAULT_CHECKS.command,
    maxRounds: isInt(rounds, 0, 3) ? rounds : DEFAULT_CHECKS.maxRounds,
    timeoutMs: isInt(minutes, 1, 120) ? minutes * 60_000 : DEFAULT_CHECKS.timeoutMs,
  };
}

/** Tests im Review (`review.runTests`, `review.testCommand`, `review.testTimeoutMinutes`, je Projekt) */
export type ReviewTestMode = "off" | "changed" | "custom";
export interface ReviewTestSettings {
  mode: ReviewTestMode;
  /** Befehl bei `custom` (leer: wie `off`) */
  command: string;
  /** Zeitgrenze des Testlaufs in ms (die UI-Einstellung `review.testTimeoutMinutes` in Minuten) */
  timeoutMs: number;
}
export const MAX_REVIEW_TEST_COMMAND_LENGTH = 1000;
export const DEFAULT_REVIEW_TESTS: ReviewTestSettings = { mode: "off", command: "", timeoutMs: 10 * 60_000 };

/** Werte prüfen (Grenzen wie im Register des Servers); Ungültiges wird zum Standard, `custom` ohne Befehl zu `off`. */
export function parseReviewTests(values: Record<string, unknown>): ReviewTestSettings {
  const mode = values["review.runTests"];
  const command = values["review.testCommand"];
  const minutes = values["review.testTimeoutMinutes"];
  const cmd = typeof command === "string" && command.length <= MAX_REVIEW_TEST_COMMAND_LENGTH ? command : DEFAULT_REVIEW_TESTS.command;
  const m: ReviewTestMode = mode === "changed" || mode === "custom" ? mode : "off";
  return {
    mode: m === "custom" && cmd.trim() === "" ? "off" : m,
    command: cmd,
    timeoutMs: isInt(minutes, 1, 120) ? minutes * 60_000 : DEFAULT_REVIEW_TESTS.timeoutMs,
  };
}

/** Vorbereitung der Sandbox vor dem Agent (`sandbox.setup*`, je Projekt) */
export interface SetupSettings {
  /** Shell-Befehl; leer (auch nur Leerraum) = keine Vorbereitung */
  command: string;
  /** Zeitgrenze in ms (die UI-Einstellung `sandbox.setupTimeoutMinutes` in Minuten) */
  timeoutMs: number;
  /** Phasen, in denen die Vorbereitung läuft (`sandbox.setupFor`); Fix und Konflikte sind Läufe der Phase build; Review und Plan-Prüfer (plan-review) lesen nur */
  phases: readonly SetupPhase[];
}
export type SetupPhase = "plan" | "plan-review" | "build" | "review";
/** Werte von `sandbox.setupFor` und die Phasen, die sie abdecken */
export const SETUP_FOR: Record<string, readonly SetupPhase[]> = {
  without_review: ["plan", "build"],
  build_only: ["build"],
  all: ["plan", "plan-review", "build", "review"],
};
export const MAX_SETUP_COMMAND_LENGTH = 1000;
export const DEFAULT_SETUP: SetupSettings = { command: "", timeoutMs: 10 * 60_000, phases: SETUP_FOR["without_review"] ?? [] };

/** Werte der Projekte prüfen (Grenzen wie im Register des Servers); Ungültiges wird zum Standard. */
export function parseSetup(values: Record<string, unknown>): SetupSettings {
  const command = values["sandbox.setupCommand"];
  const minutes = values["sandbox.setupTimeoutMinutes"];
  const For = values["sandbox.setupFor"];
  const phases = typeof For === "string" && Object.hasOwn(SETUP_FOR, For) ? SETUP_FOR[For] : undefined;
  return {
    phases: phases ?? DEFAULT_SETUP.phases,
    command: typeof command === "string" && command.length <= MAX_SETUP_COMMAND_LENGTH ? command : DEFAULT_SETUP.command,
    timeoutMs: isInt(minutes, 1, 120) ? minutes * 60_000 : DEFAULT_SETUP.timeoutMs,
  };
}

/** Projektteile der Prompts je Rolle (`prompts.<rolle>`, je Projekt); leer = kein Teil */
export interface PromptSettings {
  planner: string;
  "plan-critic": string;
  implementer: string;
  reviewer: string;
}
export const MAX_PROMPT_LENGTH = 8000;
export const DEFAULT_PROMPTS: PromptSettings = { planner: "", "plan-critic": "", implementer: "", reviewer: "" };

/** Werte der Projekte prüfen (Grenze wie im Register des Servers); Ungültiges oder Zulanges wird zu "". */
export function parsePrompts(values: Record<string, unknown>): PromptSettings {
  const text = (key: string): string => {
    const v = values[key];
    return typeof v === "string" && v.length <= MAX_PROMPT_LENGTH ? v : "";
  };
  return { planner: text("prompts.planner"), "plan-critic": text("prompts.plan-critic"), implementer: text("prompts.implementer"), reviewer: text("prompts.reviewer") };
}

/** Skills je Rolle (`skills.<rolle>`, je Projekt; Entscheidung 0029, Baustein B) */
export interface SkillRule {
  mode: "all" | "none" | "list";
  /** Nur bei `list`: die gewünschten Skill-Namen (ohne Duplikate, in der Reihenfolge der Einstellung) */
  names: string[];
  /** Nur bei `list`: wie `names`, aber mit der Quelle (`quine:`/`repo:`; ohne Präfix: Repo vor Sammlung) */
  refs?: { name: string; source?: "quine" | "repo" }[];
  /** Der Wert war nicht lesbar; es gilt `none` (fail closed) und das Live-Log sagt es */
  invalid?: true;
}
export interface SkillSettings {
  planner: SkillRule;
  "plan-critic": SkillRule;
  implementer: SkillRule;
  reviewer: SkillRule;
}
export const MAX_SKILLS_LENGTH = 1000;
/** Gültiger Skill-Name (Ordnername unter `.claude/skills/`); gespiegelt aus dem Server und im Agent-Plugin */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const DEFAULT_SKILL_RULE: SkillRule = { mode: "all", names: [] };
export const DEFAULT_SKILLS: SkillSettings = { planner: DEFAULT_SKILL_RULE, "plan-critic": DEFAULT_SKILL_RULE, implementer: DEFAULT_SKILL_RULE, reviewer: DEFAULT_SKILL_RULE };

/**
 * Eine Einstellung `skills.<rolle>` lesen: `all`, `none` oder Komma-Liste (Leerraum getrimmt, leere Teile verworfen,
 * Duplikate entfernt; `all`/`none` nur allein). Nicht gesetzt (`undefined`) = Standard `all`. Alles Ungültige (kein Text, zu lang,
 * ungültiger Name, `all` in einer Liste, nichts übrig) wird zu `none` mit `invalid`: Der Server prüft die Form schon; ein Wert,
 * den der Worker nicht versteht, soll nicht mehr öffnen als gewollt.
 */
export function parseSkillRule(raw: unknown): SkillRule {
  if (raw === undefined) return DEFAULT_SKILL_RULE;
  const bad: SkillRule = { mode: "none", names: [], invalid: true };
  if (typeof raw !== "string" || raw.length > MAX_SKILLS_LENGTH) return bad;
  const parts = [...new Set(raw.split(",").map((p) => p.trim()).filter((p) => p !== ""))];
  if (parts.length === 0) return bad;
  if (parts.length === 1 && parts[0] === "all") return DEFAULT_SKILL_RULE;
  if (parts.length === 1 && parts[0] === "none") return { mode: "none", names: [] };
  const refs = parts.map((p) => { const m = /^(quine|repo):(.*)$/.exec(p); return m ? { name: m[2] as string, source: m[1] as "quine" | "repo" } : { name: p }; });
  if (parts.some((p) => p === "all" || p === "none") || refs.some((r) => !SKILL_NAME.test(r.name))) return bad;
  return { mode: "list", names: [...new Set(refs.map((r) => r.name))], ...(refs.some((r) => r.source !== undefined) ? { refs } : {}) };
}

/** Werte der Projekte prüfen; fehlende Werte gelten als `all`. */
export function parseSkills(values: Record<string, unknown>): SkillSettings {
  return { planner: parseSkillRule(values["skills.planner"]), "plan-critic": parseSkillRule(values["skills.plan-critic"]), implementer: parseSkillRule(values["skills.implementer"]), reviewer: parseSkillRule(values["skills.reviewer"]) };
}

/** Höchstzahl der Namen in `skills.<rolle>.invoke` (Server: `MAX_SKILL_INVOKE`) */
export const MAX_SKILL_INVOKE = 10;
/** Ausdrücklich aufzurufende Skills je Rolle (`skills.<rolle>.invoke`): Namen in der Reihenfolge der Einstellung */
export interface SkillInvokeSettings {
  planner: string[];
  "plan-critic": string[];
  implementer: string[];
  reviewer: string[];
}
export const DEFAULT_SKILL_INVOKE: SkillInvokeSettings = { planner: [], "plan-critic": [], implementer: [], reviewer: [] };

/**
 * `skills.<rolle>.invoke` lesen: Komma-Liste gültiger Skill-Namen (getrimmt, Reihenfolge bleibt, ohne Duplikate). Nicht gesetzt
 * oder leer = keine. Alles Ungültige (kein Text, zu lang, ungültiger Name, `all`/`none`/Präfix, zu viele Namen) ergibt eine leere
 * Liste (fail closed: nie ein Name im Prompt, den der Worker nicht versteht; der Server prüft schon).
 */
export function parseSkillInvoke(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.length > MAX_SKILLS_LENGTH) return [];
  const parts = raw.split(",").map((p) => p.trim()).filter((p) => p !== "");
  if (parts.some((p) => p === "all" || p === "none" || !SKILL_NAME.test(p))) return [];
  const unique = [...new Set(parts)];
  return unique.length > MAX_SKILL_INVOKE ? [] : unique;
}

export function parseSkillInvokeSettings(values: Record<string, unknown>): SkillInvokeSettings {
  return { planner: parseSkillInvoke(values["skills.planner.invoke"]), "plan-critic": parseSkillInvoke(values["skills.plan-critic.invoke"]), implementer: parseSkillInvoke(values["skills.implementer.invoke"]), reviewer: parseSkillInvoke(values["skills.reviewer.invoke"]) };
}

/** Standard von `skills.paths` (Server: `DEFAULT_SKILL_PATHS`) */
export const DEFAULT_SKILL_PATHS: readonly string[] = [".claude/skills", ".agents/skills"];
export const MAX_SKILL_PATHS = 5;
const SAFE_SKILL_DIR = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/**
 * `skills.paths` lesen: Komma-Liste relativer Ordner (höchstens 5, ohne `..`, ohne Duplikate). Nicht gesetzt = Standard.
 * Ein ungültiger Wert ergibt eine leere Liste (fail closed: keine Skills; der Server prüft schon).
 */
export function parseSkillPaths(raw: unknown): string[] {
  if (raw === undefined) return [...DEFAULT_SKILL_PATHS];
  if (typeof raw !== "string" || raw.length > 1000) return [];
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.some((p) => p === "" || p.startsWith("/") || !SAFE_SKILL_DIR.test(p) || p.split("/").some((seg) => seg === "." || seg === ".."))) return [];
  const unique = [...new Set(parts)];
  return unique.length > MAX_SKILL_PATHS ? [] : unique;
}

/** Werte, die der Worker ohne UI hat. */
export interface SettingsBase {
  concurrency: { value: number; source: SettingSource };
  timeoutMs: { value: number; source: SettingSource };
  /** Harte Obergrenze des Agent-Plugins (`timeoutMs` seiner Konfiguration), falls bekannt */
  maxTimeoutMs: number | null;
}

/** Das, was Worker und Aufträge brauchen (Tests ersetzen es durch einen festen Wert). */
export interface SettingsReader {
  /** Kennung dieses Worker-Prozesses (der claim nennt sie dem Server); fehlt bei festen Test-Werten */
  readonly workerId?: string;
  readonly concurrency: number;
  readonly timeoutMs: number;
  /** Abstand der Zwischensicherung für ein Projekt in ms (0 = aus) */
  snapshotIntervalMs(projectId: string): number;
  /** `secrets.patterns` für ein Projekt (Standard und bei ungültigem Wert `block`) */
  secretPatternMode(projectId: string): SecretPatternMode;
  /** `checks.*` für ein Projekt (ohne Wert: Standard `agent`) */
  checks(projectId: string): ChecksSettings;
  /** `sandbox.setup*` für ein Projekt (ohne Wert: Standard, keine Vorbereitung) */
  setup(projectId: string): SetupSettings;
  /** `review.runTests` u. a. für ein Projekt (ohne Wert: Standard `off`) */
  reviewTests(projectId: string): ReviewTestSettings;
  /** `prompts.*` für ein Projekt (ohne Wert: leer) */
  prompts(projectId: string): PromptSettings;
  /** `skills.*` für ein Projekt (ohne Wert: `all`) */
  skills(projectId: string): SkillSettings;
  /** `skills.<rolle>.invoke` für ein Projekt (ohne Wert: keine) */
  skillInvoke?(projectId: string): SkillInvokeSettings;
  /** `skills.paths` für ein Projekt (ohne Wert: `.claude/skills`, `.agents/skills`) */
  skillPaths?(projectId: string): string[];
  /** `artifacts.paths` für ein Projekt (ohne Wert: keine Muster; ein ungültiger Wert ergibt keine Muster und `error`) */
  artifactGlobs?(projectId: string): { globs: string[]; error?: string };
  /** `preview.*` für ein Projekt (ohne Wert: aus) */
  preview?(projectId: string): PreviewSettings;
  /** `quality.*` für ein Projekt (ohne Wert: Scorecard aus) */
  quality?(projectId: string): QualitySettings;
  /**
   * Aktuellen Stand holen; wirft nie. Mit `maxAgeMs` nur, wenn die letzte Abfrage länger her ist (für Plätze, die gerade
   * nichts abholen dürfen); ohne Angabe immer (vor jedem `claim`).
   */
  refresh(maxAgeMs?: number): Promise<void>;
  start(): void;
  stop(): void;
}

/** Feste Werte ohne Server-Abfrage (Standard, wenn kein `settings` übergeben wird). */
export function fixedSettings(concurrency: number, timeoutMs: number = DEFAULT_AGENT_TIMEOUT_MS, snapshotIntervalMs = 0, patternMode: SecretPatternMode = DEFAULT_PATTERN_MODE): SettingsReader {
  return { concurrency, timeoutMs, snapshotIntervalMs: () => snapshotIntervalMs, secretPatternMode: () => patternMode, checks: () => DEFAULT_CHECKS, setup: () => DEFAULT_SETUP, reviewTests: () => DEFAULT_REVIEW_TESTS, prompts: () => DEFAULT_PROMPTS, skills: () => DEFAULT_SKILLS, refresh: async () => undefined, start() {}, stop() {} };
}

interface UiValues {
  concurrency: number | null;
  timeoutMs: number | null;
  snapshotIntervalMs: number | null;
  projects: Record<string, number>;
  /** `secrets.patterns` je Projekt (nur Werte des Servers; ungültige Werte werden zu `block`) */
  patternModes: Record<string, SecretPatternMode>;
  checks: Record<string, ChecksSettings>;
  setup: Record<string, SetupSettings>;
  reviewTests: Record<string, ReviewTestSettings>;
  prompts: Record<string, PromptSettings>;
  skills: Record<string, SkillSettings>;
  skillInvoke: Record<string, SkillInvokeSettings>;
  skillPaths: Record<string, string[]>;
  artifactGlobs: Record<string, { globs: string[]; error?: string }>;
  preview: Record<string, PreviewSettings>;
  quality: Record<string, QualitySettings>;
}

const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

export class WorkerSettings implements SettingsReader {
  private ui: UiValues = { concurrency: null, timeoutMs: null, snapshotIntervalMs: null, projects: {}, patternModes: {}, checks: {}, setup: {}, reviewTests: {}, prompts: {}, skills: {}, skillInvoke: {}, skillPaths: {}, artifactGlobs: {}, preview: {}, quality: {} };
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<void> | undefined;
  private failing = false;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  /** Stabile Kennung aus `QUINE_WORKER_ID`, sonst zufällig je Prozessstart (dann gilt ein UI-Wert nur bis zum Neustart) */
  readonly workerId: string;
  private readonly intervalMs: number;
  private netResult: NetCheckResult | undefined;
  private netRunning: Promise<void> | undefined;
  private netStartedAt = Number.NEGATIVE_INFINITY;
  private handledRequest = Number.NEGATIVE_INFINITY;
  /** Angeforderter, aber noch nicht gestarteter Test (Abstand oder laufender Test stand im Weg) */
  private pendingRequest = false;
  private mcpTesting = false;

  constructor(
    private readonly opts: {
      api: Pick<ServerApi, "settings">;
      base: SettingsBase;
      log: Logger;
      intervalMs?: number;
      /** Laufende Jobs dieses Workers; wird bei jeder Meldung mitgesendet (ohne Angabe: keine `jobs`) */
      running?: () => RunningJobInfo[];
      /** Selbsttest des Sandbox-Netzes (ohne Angabe: keiner); das Ergebnis geht mit jeder Meldung als `sandboxNet` an den Server */
      selfTest?: () => Promise<NetCheckResult>;
      /** Testaufruf eines MCP-Servers, wenn der Server einen anfordert (`mcpTestPending`) */
      mcpTest?: () => Promise<unknown>;
      /** Freier Platz (wird mit jeder Meldung als `disk` gesendet; ohne Angabe: nicht gemeldet) */
      disk?: () => Promise<DiskReport | undefined>;
      /** Last des Rechners (wird mit jeder Meldung als `host` gesendet; ohne Angabe: nicht gemeldet) */
      host?: () => Promise<HostReport | undefined>;
      /** Zähler des Aufräumens verwaister Sandboxes (`sandboxCleanup`) */
      cleanup?: () => SweepStats;
      /** Mindestabstand zweier Selbsttests in ms */
      selfTestMinGapMs?: number;
      /** Build-Commit dieses Workers; geht mit jeder Meldung als `buildSha` an den Server (ohne Angabe: kein Feld) */
      buildSha?: string;
      /** Namen der Agent-Zugangsdaten, die in der Umgebung des Workers gesetzt sind (nie Werte; Entscheidung 0048); ohne Angabe: kein Feld */
      agentSecretsEnv?: () => string[];
      /** Stabile Kennung (`QUINE_WORKER_ID`); ohne Angabe zufällig */
      workerId?: string;
    },
  ) {
    this.workerId = opts.workerId ?? `worker-${randomBytes(4).toString("hex")}`;
    this.intervalMs = opts.intervalMs ?? SETTINGS_POLL_MS;
  }

  /** Gleichzeitige Jobs: UI-Wert für diesen Worker (der Server antwortet je Kennung) vor Umgebung/Datei vor Standard */
  get concurrency(): number {
    return this.ui.concurrency ?? this.opts.base.concurrency.value;
  }

  /** Zeitlimit eines Agent-Laufs in ms */
  get timeoutMs(): number {
    return this.ui.timeoutMs ?? this.opts.base.timeoutMs.value;
  }

  /** Abstand der Zwischensicherung für ein Projekt (0 = aus). Der Timer der Sicherung liest ihn bei jedem Durchlauf neu. */
  snapshotIntervalMs(projectId: string): number {
    return this.ui.projects[projectId] ?? this.ui.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS;
  }

  /** `secrets.patterns` des Projekts: Projektwert, sonst `block`. Ein unbekannter Wert zählt als `block` (fail closed). */
  secretPatternMode(projectId: string): SecretPatternMode {
    return this.ui.patternModes[projectId] ?? DEFAULT_PATTERN_MODE;
  }

  /** `checks.*` des Projekts: Projektwerte, sonst Standard (`agent`) */
  checks(projectId: string): ChecksSettings {
    return this.ui.checks[projectId] ?? DEFAULT_CHECKS;
  }

  /** `sandbox.setup*` des Projekts: Projektwerte, sonst Standard (keine Vorbereitung) */
  setup(projectId: string): SetupSettings {
    return this.ui.setup[projectId] ?? DEFAULT_SETUP;
  }

  /** `review.runTests` u. a. des Projekts: Projektwerte, sonst Standard (aus) */
  reviewTests(projectId: string): ReviewTestSettings {
    return this.ui.reviewTests[projectId] ?? DEFAULT_REVIEW_TESTS;
  }

  /** `prompts.*` des Projekts: Projektwerte, sonst leer */
  prompts(projectId: string): PromptSettings {
    return this.ui.prompts[projectId] ?? DEFAULT_PROMPTS;
  }

  /** `skills.paths` des Projekts: Projektwert, sonst Standard */
  skillPaths(projectId: string): string[] {
    return this.ui.skillPaths[projectId] ?? [...DEFAULT_SKILL_PATHS];
  }

  /** `preview.*` des Projekts: Projektwert, sonst aus */
  preview(projectId: string): PreviewSettings {
    return this.ui.preview[projectId] ?? DEFAULT_PREVIEW;
  }

  /** `artifacts.paths` des Projekts: Projektwert, sonst keine Muster */
  artifactGlobs(projectId: string): { globs: string[]; error?: string } {
    return this.ui.artifactGlobs[projectId] ?? { globs: [] };
  }

  /** `quality.*` des Projekts: Projektwerte, sonst aus */
  quality(projectId: string): QualitySettings {
    return this.ui.quality[projectId] ?? DEFAULT_QUALITY;
  }

  /** `skills.<rolle>.invoke` des Projekts: Projektwerte, sonst keine */
  skillInvoke(projectId: string): SkillInvokeSettings {
    return this.ui.skillInvoke[projectId] ?? DEFAULT_SKILL_INVOKE;
  }

  /** `skills.*` des Projekts: Projektwerte, sonst `all` */
  skills(projectId: string): SkillSettings {
    return this.ui.skills[projectId] ?? DEFAULT_SKILLS;
  }

  /** Letztes Ergebnis des Selbsttests des Sandbox-Netzes */
  get sandboxNet(): NetCheckResult | undefined {
    return this.netResult;
  }

  /**
   * Startet den Selbsttest (höchstens einen zugleich, Mindestabstand `selfTestMinGapMs`, Standard 30 s; mit `force` ohne Abstand).
   * Eine Anforderung (`pendingRequest`) gilt erst als erledigt, wenn ein danach gestarteter Test läuft; sie wird bei den
   * nächsten Abrufen und am Ende eines Tests nachgeholt.
   * Wirft nie. Das Ergebnis geht gleich danach an den Server; die Zusage ist erfüllt, wenn der Test durch ist.
   */
  runSelfTest(force = false): Promise<void> {
    const { selfTest, log } = this.opts;
    if (!selfTest) return Promise.resolve();
    if (this.netRunning) return this.netRunning;
    if (!force && Date.now() - this.netStartedAt < (this.opts.selfTestMinGapMs ?? 30_000)) return Promise.resolve();
    this.netStartedAt = Date.now();
    this.pendingRequest = false;
    this.netRunning = selfTest()
      .then((result) => {
        this.netResult = result;
        if (!result.ok) log.warn("Selbsttest des Sandbox-Netzes: nicht alles erreichbar", { hosts: result.hosts.filter((h) => !h.ok).map((h) => `${h.host} (${h.reason ?? "?"})`).join(", "), fehler: result.error });
        else log.info("Selbsttest des Sandbox-Netzes bestanden", { hosts: result.hosts.length });
      })
      .catch((error: unknown) => log.warn("Selbsttest des Sandbox-Netzes fehlgeschlagen", { message: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        this.netRunning = undefined;
        if (this.pendingRequest) void this.runSelfTest();
      });
    return this.netRunning.then(() => this.refresh());
  }

  /** Fragt den Server alle `intervalMs`; ein Aufruf reicht. */
  start(): void {
    this.timer ??= setInterval(() => void this.refresh(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Holt den Stand beim Server. Gleichzeitige Aufrufe teilen sich eine Anfrage. Bei Fehlern bleibt der letzte Stand (nur Warnung). */
  refresh(maxAgeMs?: number): Promise<void> {
    if (maxAgeMs !== undefined && !this.inflight && Date.now() - this.lastAttemptAt < maxAgeMs) return Promise.resolve();
    this.inflight ??= this.fetchOnce().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async fetchOnce(): Promise<void> {
    const { base, api, log } = this.opts;
    this.lastAttemptAt = Date.now();
    try {
      const disk = await this.opts.disk?.().catch(() => undefined);
      const host = await this.opts.host?.().catch(() => undefined);
      const reply = await api.settings(this.workerId, {
        "worker.concurrency": base.concurrency,
        "agent.timeoutMs": base.timeoutMs,
        "agent.maxTimeoutMs": base.maxTimeoutMs,
      }, this.opts.running?.(), this.netResult, { ...(disk ? { disk } : {}), ...(host && Object.keys(host).length > 0 ? { host } : {}), ...(this.opts.cleanup ? { sandboxCleanup: this.opts.cleanup() } : {}), ...(this.opts.buildSha ? { buildSha: this.opts.buildSha } : {}), ...(this.opts.agentSecretsEnv ? { agentSecretsEnv: this.opts.agentSecretsEnv() } : {}) });
      this.ui = this.parse(reply);
      // Hat die Web-UI den Test angefordert (neuer als das letzte Ergebnis), wird die Anforderung gemerkt und nachgeholt,
      // sobald kein Test läuft und der Mindestabstand abgelaufen ist. Jede Anforderung wird nur einmal ausgewertet;
      // erledigt ist sie erst, wenn ein danach gestarteter Test läuft (bei Uhrzeitabweichung keine Schleife).
      const requested = Date.parse(reply.selfTestRequestedAt ?? "");
      if (this.opts.selfTest && Number.isFinite(requested) && requested > this.handledRequest) {
        this.handledRequest = requested;
        if (!(requested <= Date.parse(this.netResult?.checkedAt ?? ""))) this.pendingRequest = true;
      }
      if (this.opts.selfTest && this.pendingRequest) void this.runSelfTest();
      // Testaufruf eines MCP-Servers (Entscheidung 0037): höchstens einer zugleich
      if (reply.mcpTestPending === true && this.opts.mcpTest && !this.mcpTesting) {
        this.mcpTesting = true;
        void this.opts.mcpTest().catch((error: unknown) => log.warn("MCP-Testaufruf fehlgeschlagen", { message: error instanceof Error ? error.message : String(error) })).finally(() => (this.mcpTesting = false));
      }
      if (this.failing) log.info("Einstellungen vom Server wieder abrufbar");
      this.failing = false;
    } catch (error) {
      if (!this.failing) {
        log.warn("Einstellungen konnten nicht abgerufen werden; es gelten die zuletzt bekannten Werte", { message: error instanceof Error ? error.message : String(error) });
      }
      this.failing = true;
    }
  }

  /** Übernimmt nur gültige Werte; alles andere zählt als „nicht gesetzt“. */
  private parse(reply: { values?: Record<string, unknown>; projects?: Record<string, Record<string, unknown>> }): UiValues {
    const v = reply.values ?? {};
    const projects: Record<string, number> = {};
    const patternModes: Record<string, SecretPatternMode> = {};
    const checks: Record<string, ChecksSettings> = {};
    const setup: Record<string, SetupSettings> = {};
    const reviewTests: Record<string, ReviewTestSettings> = {};
    const prompts: Record<string, PromptSettings> = {};
    const skills: Record<string, SkillSettings> = {};
    const skillInvoke: Record<string, SkillInvokeSettings> = {};
    const skillPaths: Record<string, string[]> = {};
    const artifactGlobs: Record<string, { globs: string[]; error?: string }> = {};
    const preview: Record<string, PreviewSettings> = {};
    const quality: Record<string, QualitySettings> = {};
    for (const [id, values] of Object.entries(reply.projects ?? {})) {
      const interval = values["snapshot.intervalMs"];
      if (isInt(interval, 0)) projects[id] = interval;
      if (values["secrets.patterns"] !== undefined) patternModes[id] = parsePatternMode(values["secrets.patterns"]);
      if (Object.keys(values).some((k) => k.startsWith("checks."))) checks[id] = parseChecks(values);
      if (Object.keys(values).some((k) => k.startsWith("sandbox."))) setup[id] = parseSetup(values);
      if (Object.keys(values).some((k) => k.startsWith("review."))) reviewTests[id] = parseReviewTests(values);
      if (Object.keys(values).some((k) => k.startsWith("prompts."))) prompts[id] = parsePrompts(values);
      if (Object.keys(values).some((k) => k.startsWith("skills."))) skills[id] = parseSkills(values);
      if (Object.keys(values).some((k) => /^skills\..+\.invoke$/.test(k))) skillInvoke[id] = parseSkillInvokeSettings(values);
      if (values["skills.paths"] !== undefined) skillPaths[id] = parseSkillPaths(values["skills.paths"]);
      if (Object.keys(values).some((k) => k.startsWith("quality."))) quality[id] = parseQuality(values);
      if (values["artifacts.paths"] !== undefined) artifactGlobs[id] = parseArtifactGlobs(values["artifacts.paths"]);
      if (Object.keys(values).some((k) => k.startsWith("preview."))) preview[id] = parsePreviewSettings(values);
    }
    return {
      concurrency: isInt(v["worker.concurrency"], 1, 1000) ? v["worker.concurrency"] : null,
      timeoutMs: isInt(v["agent.timeoutMs"], 1) ? v["agent.timeoutMs"] : null,
      snapshotIntervalMs: isInt(v["snapshot.intervalMs"], 0) ? v["snapshot.intervalMs"] : null,
      projects,
      patternModes,
      checks,
      setup,
      reviewTests,
      prompts,
      skills,
      skillInvoke,
      skillPaths,
      artifactGlobs,
      preview,
      quality,
    };
  }
}
