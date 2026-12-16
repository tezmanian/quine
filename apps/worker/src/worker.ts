import type { AgentAdapter, Logger, SandboxProvider, ScmProvider } from "@quine/plugin-sdk";
import { DEFAULT_SKILLS_PATHS } from "./skills.js";
import { DEFAULT_QUALITY } from "./scorecard.js";
import { HttpError, type ClaimResult, type RunningJobInfo, type ServerApi } from "./api.js";
import type { WorkerConfig } from "./config.js";
import { JobRun, type JobOutcome } from "./job.js";
import { DiskMonitor, toDiskReport, type DiskReport } from "./disk.js";
import { HostStats, type HostReport } from "./host-stats.js";
import { SandboxJanitor, SandboxRegistry, type SweepStats } from "./janitor.js";
import { DEFAULT_SKILL_INVOKE, MAX_UI_CONCURRENCY, fixedSettings, type SettingsReader } from "./settings.js";
import type { GitRunner } from "./push.js";
import type { NamedSecret } from "./secrets.js";
import type { GitBufferRunner } from "./patch.js";
import { DEFAULT_PREVIEW } from "./preview.js";

export interface WorkerDeps {
  api: Pick<ServerApi, "claim" | "events" | "heartbeat" | "complete" | "fail" | "patch"> & Partial<Pick<ServerApi, "reportSkills" | "returnAgentSecret" | "fetchSkill">>;
  /** Standard-Agent (`QUINE_AGENT_PLUGIN`): für Jobs ohne Angabe des Agent-Plugins */
  agent: AgentAdapter;
  /**
   * Alle geladenen und einsatzbereiten Agent-Adapter, nach `AgentAdapter.id` (= Kurzname des Agent-Plugins, `agentOptions.plugin`).
   * Ohne Angabe nur `agent`. Der Worker nennt sie beim claim; ein Job für einen anderen Adapter wird nicht gestartet.
   */
  agents?: ReadonlyMap<string, AgentAdapter>;
  /** Netz-Freigabe je Adapter (Plugin-Rechte + Zusatz des Betreibers); ohne Eintrag gilt `networkAllow` */
  networkAllowByAgent?: ReadonlyMap<string, readonly string[]>;
  /** Namen aus `permissions.secrets` je Adapter: nur sie übernimmt ein Job aus `claim.agentSecrets` (Entscheidung 0048); ohne Eintrag wird nichts übernommen */
  agentSecretNamesByAgent?: ReadonlyMap<string, readonly string[]>;
  /** Wiederholungen der Rückgabe erneuerter Agent-Zugangsdaten (Tests) */
  agentSecretReturn?: import("./agent-secrets.js").ReturnOptions;
  sandbox: SandboxProvider;
  config: Pick<WorkerConfig, "concurrency" | "pollMs" | "pollMaxMs" | "eventRetries" | "eventRetryDelayMs" | "heartbeatMs" | "model" | "effort" | "gitAuthorName" | "gitAuthorEmail" | "patchMaxBytes"> & Partial<Pick<WorkerConfig, "dataDir" | "orphanSweepMs" | "minFreePercent" | "sandboxWorkDir" | "artifactMaxBytes">>;
  scm: ScmProvider;
  scmName: string;
  /** Bekannte Secrets des Workers (Plugins laut Manifest, Worker-Token), siehe `buildKnownSecrets` */
  knownSecrets?: readonly NamedSecret[];
  git?: GitRunner;
  /** Austauschbar für Tests (Byte-genaue Ausgabe: Diffs von Patch und Sicherung) */
  gitBuffer?: GitBufferRunner;
  networkAllow: readonly string[];
  log: Logger;
  /**
   * Einstellungen der Web-UI (gleichzeitige Jobs, Zeitlimit). Ohne Angabe gelten `config.concurrency` und der Standard
   * des Zeitlimits fest; `prepareWorker` übergibt die Abfrage beim Server.
   */
  settings?: SettingsReader;
  /** Zum Testen: andere Wartefunktion (Standard `setTimeout`) */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Wird nach jedem Job aufgerufen (Tests, Diagnose) */
  onJobFinished?: (jobId: string, outcome: JobOutcome) => void;
}

/** Die Phasen, die ein Agent-Plugin übernehmen kann. */
const KINDS = ["plan", "plan-review", "build", "review", "learner", "answerer", "analyze", "automation"] as const;

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/**
 * Die Schleife des Workers: Job holen → `JobRun` → nächster Job. Bis zu `concurrency` Jobs laufen gleichzeitig,
 * jeder mit eigener Sandbox. Die Zahl kommt aus den Einstellungen und kann sich im Betrieb ändern (Entscheidung 0019 B):
 * Der Worker legt Plätze bis zur größten erlaubten Zahl an, ein Platz holt aber nur dann einen Job, wenn weniger als
 * `concurrency` Jobs belegt sind. Senken bricht nie einen laufenden Job ab; Erhöhen gilt sofort für neue Jobs. Nichts zu tun: kurz warten (`pollMs`). Fehler beim Abholen (Server weg): wachsende Wartezeit
 * bis `pollMaxMs`. 401/403 (falsches Token) ist nicht heilbar und beendet den Worker mit einem Fehler.
 */
export class Worker {
  private stopping = false;
  private fatal: Error | undefined;
  private readonly stopSignal = new AbortController();
  private readonly active = new Set<JobRun>();
  private running: Promise<void> | undefined;
  private readonly settings: SettingsReader;
  /** Belegte Plätze: laufende Jobs plus Plätze, die gerade abholen (zwischen Prüfung und `claim`) */
  private reserved = 0;
  private readonly agents: ReadonlyMap<string, AgentAdapter>;
  /** Geladene Adapter nach id; der claim nennt sie immer (auch bei einem), damit der Server keinen Job für einen nicht geladenen Adapter vergibt */
  /** Sandboxes laufender Jobs; der Janitor räumt nur auf, was hier nicht steht */
  readonly sandboxes = new SandboxRegistry();
  private readonly hostStats: HostStats;
  readonly janitor: SandboxJanitor;
  /** Platzprüfung (nur mit `config.dataDir`) */
  readonly disk: DiskMonitor | undefined;
  private lowSpaceLogged = false;
  /** Ergebnisse der beendeten Jobs (für Tests und Diagnose) */
  readonly outcomes: { jobId: string; outcome: JobOutcome }[] = [];

  constructor(private readonly deps: WorkerDeps) {
    this.settings = deps.settings ?? fixedSettings(deps.config.concurrency);
    this.agents = new Map([[deps.agent.id, deps.agent], ...(deps.agents ?? [])]);
    this.hostStats = new HostStats({ sandbox: deps.sandbox, runningJobs: () => this.active.size });
    this.janitor = new SandboxJanitor({ sandbox: deps.sandbox, registry: this.sandboxes, log: deps.log, intervalMs: deps.config.orphanSweepMs ?? 0 });
    this.disk = deps.config.dataDir ? new DiskMonitor({ sandbox: deps.sandbox, dataDir: deps.config.dataDir, minFreePercent: deps.config.minFreePercent ?? 0, log: deps.log }) : undefined;
  }

  /** Freier Platz für den Bericht an den Server (gemessen höchstens alle 60 s); `undefined` ohne Datenordner. Wirft nie. */
  async diskReport(): Promise<DiskReport | undefined> {
    try {
      return this.disk ? toDiskReport(await this.disk.check()) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Last des Rechners für den Bericht an den Server; wirft nie */
  async hostReport(): Promise<HostReport | undefined> {
    try {
      return await this.hostStats.sample();
    } catch {
      return undefined;
    }
  }

  /** Zähler des Aufräumens für den Bericht an den Server */
  cleanupStats(): SweepStats {
    return this.janitor.stats;
  }

  /** Die laufenden Jobs für die Meldung an den Server (`POST /worker/settings`) */
  runningJobs(): RunningJobInfo[] {
    return [...this.active].map((run) => run.info());
  }

  get activeJobs(): number {
    return this.active.size;
  }

  /** Läuft, bis `stop()` gerufen wird oder ein nicht heilbarer Fehler auftritt (dann wirft es ihn). */
  run(): Promise<void> {
    this.running ??= (async () => {
      this.settings.start();
      this.janitor.start();
      const slots = Math.max(MAX_UI_CONCURRENCY, this.deps.config.concurrency, this.settings.concurrency);
      try {
        await Promise.all(Array.from({ length: slots }, () => this.slot()));
      } finally {
        this.settings.stop();
        this.janitor.stop();
      }
      if (this.fatal) throw this.fatal;
    })();
    return this.running;
  }

  /**
   * Hört auf, neue Jobs zu holen, bricht laufende ab (sie melden sich als fehlgeschlagen, der Server stellt sie
   * wieder ein), räumt ihre Sandboxes auf und kehrt zurück, wenn alles fertig ist.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.stopSignal.abort();
    this.settings.stop();
    this.janitor.stop();
    this.sandboxes.dispose();
    for (const job of this.active) job.shutdown();
    await this.running?.catch(() => undefined);
    // Auch Wiederholungen, die erst beim Beenden der Jobs geplant wurden
    this.sandboxes.dispose();
  }

  private async slot(): Promise<void> {
    const { api, agent, config, log } = this.deps;
    let failures = 0;
    while (!this.stopping) {
      // Zu wenig Platz: nichts Neues abholen (laufende Jobs bleiben unberührt). Nicht messbar: abholen (fail open).
      if (this.disk && (await this.disk.check()).lowSpace) {
        if (!this.lowSpaceLogged) {
          this.lowSpaceLogged = true;
          log.warn("Zu wenig freier Platz: der Worker holt keine neuen Jobs, bis wieder genug frei ist", { entries: this.disk.last?.entries, minFreePercent: this.disk.last?.minFreePercent });
        }
        await this.sleep(config.pollMs);
        continue;
      }
      if (this.lowSpaceLogged) {
        this.lowSpaceLogged = false;
        log.info("Wieder genug freier Platz: der Worker holt Jobs ab");
      }
      // Ist alles belegt, kann die UI inzwischen mehr erlauben: dann (höchstens einmal je pollMs) neu fragen, sonst warten.
      if (this.reserved >= this.settings.concurrency) {
        await this.settings.refresh(config.pollMs);
        if (this.reserved >= this.settings.concurrency) {
          await this.sleep(config.pollMs);
          continue;
        }
      }
      // Platz reservieren, bevor etwas abgeholt wird: sonst holen mehrere Plätze gleichzeitig mehr, als erlaubt ist.
      this.reserved += 1;
      let claimed: ClaimResult | undefined;
      try {
        await this.settings.refresh(); // frische Einstellungen vor jedem claim (Fehler behalten den letzten Stand)
        if (this.stopping || this.reserved > this.settings.concurrency) {
          this.reserved -= 1; // inzwischen gesenkt: nicht abholen
          await this.sleep(config.pollMs);
          continue;
        }
        claimed = await api.claim(KINDS, agent.id, this.settings.workerId, [...this.agents.keys()]);
        failures = 0;
      } catch (error) {
        this.reserved -= 1;
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
          this.fatal = new Error(`Der Server lehnt das Worker-Token ab (HTTP ${error.status}). QUINE_WORKER_TOKEN prüfen.`);
          this.stopping = true;
          this.stopSignal.abort();
          return;
        }
        failures += 1;
        const wait = Math.min(config.pollMaxMs, config.pollMs * 2 ** Math.min(failures, 10));
        log.warn("Jobs konnten nicht abgeholt werden", { message: error instanceof Error ? error.message : String(error), neuerVersuchInMs: wait });
        await this.sleep(wait);
        continue;
      }
      if (!claimed) {
        this.reserved -= 1;
        await this.sleep(config.pollMs);
        continue;
      }
      try {
        await this.handle(claimed);
      } finally {
        this.reserved -= 1;
      }
    }
  }

  private async handle(claimed: ClaimResult): Promise<void> {
    const { job } = claimed.claim;
    if (this.stopping) {
      // Zwischen Abholen und Beenden: nicht anfangen, dem Server gleich zurückgeben.
      await this.deps.api.fail(job.id, job.lockToken ?? "", "Worker wurde beendet").catch(() => undefined);
      return;
    }
    // Der Adapter des Agenten dieses Jobs (`agentOptions.plugin`); ohne Angabe (älterer Server) der Standard-Agent. Kein stiller Rückfall auf einen anderen Agenten.
    const wanted = claimed.claim.agentOptions?.plugin;
    const adapter = wanted === undefined ? this.deps.agent : this.agents.get(wanted);
    if (adapter === undefined) {
      const message = `Der Agent-Adapter ${wanted} ist auf diesem Worker nicht geladen oder nicht einsatzbereit (geladen: ${[...this.agents.keys()].join(", ")})`;
      this.deps.log.error("Job nicht startbar", { jobId: job.id, message });
      await this.deps.api.fail(job.id, job.lockToken ?? "", message).catch(() => undefined);
      return;
    }
    let run: JobRun;
    try {
      run = new JobRun({ ...this.deps, networkAllow: this.deps.networkAllowByAgent?.get(adapter.id) ?? this.deps.networkAllow, agent: adapter, agentSecretNames: this.deps.agentSecretNamesByAgent?.get(adapter.id) ?? [], sandboxes: this.sandboxes, timeoutMs: () => this.settings.timeoutMs, snapshotIntervalMs: () => this.settings.snapshotIntervalMs(claimed.claim.project.id), patternMode: () => this.settings.secretPatternMode(claimed.claim.project.id), checks: () => this.settings.checks(claimed.claim.project.id), setup: () => this.settings.setup(claimed.claim.project.id), reviewTests: () => this.settings.reviewTests(claimed.claim.project.id), prompts: () => this.settings.prompts(claimed.claim.project.id), skills: () => this.settings.skills(claimed.claim.project.id), skillInvoke: () => this.settings.skillInvoke?.(claimed.claim.project.id) ?? DEFAULT_SKILL_INVOKE, skillPaths: () => this.settings.skillPaths?.(claimed.claim.project.id) ?? [...DEFAULT_SKILLS_PATHS], artifactGlobs: () => this.settings.artifactGlobs?.(claimed.claim.project.id) ?? { globs: [] }, preview: () => this.settings.preview?.(claimed.claim.project.id) ?? DEFAULT_PREVIEW, quality: () => this.settings.quality?.(claimed.claim.project.id) ?? DEFAULT_QUALITY, ...(this.deps.config.sandboxWorkDir === undefined ? {} : { extraReposDir: this.deps.config.sandboxWorkDir }) }, claimed);
    } catch (error) {
      this.deps.log.error("Job nicht startbar", { jobId: job.id, message: error instanceof Error ? error.message : String(error) });
      return;
    }
    this.active.add(run);
    try {
      const outcome = await run.start();
      this.outcomes.push({ jobId: job.id, outcome });
      this.deps.onJobFinished?.(job.id, outcome);
    } catch (error) {
      this.deps.log.error("Job ist unerwartet abgebrochen", { jobId: job.id, message: error instanceof Error ? error.message : String(error) });
    } finally {
      this.active.delete(run);
    }
  }

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? defaultSleep)(ms, this.stopSignal.signal);
  }
}
