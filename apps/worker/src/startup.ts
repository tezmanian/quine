import { readFileSync } from "node:fs";
import { PluginHost, TypedEventBus, envSecretSource, type DiscoveredPlugin } from "@quine/core";
import type { AgentAdapter, Logger, PluginManifest, SandboxProvider, ScmProvider } from "@quine/plugin-sdk";
import { ServerApi } from "./api.js";
import { loadWorkerConfig, type Env, type WorkerConfig } from "./config.js";
import type { JobOutcome } from "./job.js";
import { consoleLogger } from "./log.js";
import { runNetSelfTest } from "./net-check.js";
import { runMcpTest } from "./mcp-test.js";
import { StartupError, checkImageVersion } from "./probe.js";
import { DEFAULT_AGENT_TIMEOUT_MS, WorkerSettings, type SettingsBase } from "./settings.js";
import type { GitRunner } from "./push.js";
import type { GitBufferRunner } from "./patch.js";
import { buildKnownSecrets } from "./secrets.js";
import { Worker } from "./worker.js";
import { SKILLS_AGENT_IDS } from "./skills.js";
import { buildSha } from "./build-sha.js";

export { StartupError } from "./probe.js";

export interface StartOptions {
  /** Umgebung, aus der gelesen wird. Standard `process.env`; Tests übergeben ein eigenes Objekt. */
  env?: Env;
  /** Überschreibt einzelne Einstellungen (für Tests). */
  config?: Partial<WorkerConfig>;
  logger?: Logger;
  pluginLogger?: (pluginName: string) => Logger;
  fetch?: typeof fetch;
  onJobFinished?: (jobId: string, outcome: JobOutcome) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Nur für Tests: andere Git-Ausführung (zeichnet Argumente und Umgebung auf) */
  git?: GitRunner;
  /** Austauschbar für Tests (Byte-genaue Ausgabe: Diffs von Patch und Sicherung) */
  gitBuffer?: GitBufferRunner;
}

export interface PreparedWorker {
  worker: Worker;
  /** Einstellungen der Web-UI beim Worker (wirksame Werte, Abfrage beim Server) */
  settings: WorkerSettings;
  config: WorkerConfig;
  host: PluginHost;
  api: ServerApi;
  /** Standard-Agent (`QUINE_AGENT_PLUGIN`) */
  agent: AgentAdapter;
  /** Alle geladenen, einsatzbereiten Agent-Adapter nach `id` (der Standard-Agent plus weitere, deren Anmeldung gesetzt ist) */
  agents: ReadonlyMap<string, AgentAdapter>;
  sandbox: SandboxProvider;
  scm: ScmProvider;
  /** Hosts, die die Sandbox erreichen darf (Vereinigung über alle geladenen Agent-Plugins; je Job gilt die Liste seines Adapters) */
  networkAllow: string[];
  /** Namen der Plugins, die im Plugin-Ordner liegen, aber nicht geladen wurden (der Worker lädt nur Agent und Sandbox) */
  skipped: string[];
  /** IDs der verwaisten Sandboxes, die beim Start entfernt wurden */
  removedOrphans: string[];
}

function readPluginConfigs(path: string): Record<string, Record<string, unknown>> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (cause) {
    throw new StartupError(`${path} ist kein gültiges JSON`, { cause });
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new StartupError(`${path}: erwartet ein Objekt { "<plugin-name>": { … } }`);
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, value] of Object.entries(json)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StartupError(`${path}: Konfiguration von ${name} muss ein Objekt sein`);
    result[name] = value as Record<string, unknown>;
  }
  return result;
}

/** Kennt das Plugin diese Einstellung? Der Worker setzt nur, was das `configSchema` des Plugins vorsieht. */
function supports(manifest: PluginManifest, key: string): boolean {
  const props = (manifest.configSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return props !== undefined && key in props;
}

function pick(plugins: DiscoveredPlugin[], name: string, extensionPoint: "agent" | "sandbox" | "scm", config: WorkerConfig): DiscoveredPlugin {
  const found = plugins.find((p) => p.manifest.name === name);
  if (!found) throw new StartupError(`${extensionPoint}-Plugin ${name} nicht gefunden in ${config.pluginsDir}`);
  if (found.manifest.extensionPoint !== extensionPoint) {
    throw new StartupError(`${name} ist ein ${found.manifest.extensionPoint}-Plugin, gebraucht wird ein ${extensionPoint}-Plugin`);
  }
  return found;
}

/**
 * Bereitet den Worker vor, ohne Jobs abzuholen:
 *
 * 1. Konfiguration und `.env` lesen (Server-URL, Token, Secrets der Agenten).
 * 2. Plugin-Host starten und **nur** das Agent- und das Sandbox-Plugin laden; alle anderen Plugins bleiben unberührt.
 * 3. `detect()` des Agenten: nicht einsatzbereit (z. B. Token fehlt) → Start scheitert.
 * 4. Verwaiste Sandboxes aus einem früheren Lauf über `list()` finden und mit `destroy()` entfernen.
 * 5. Eine kurzlebige Sandbox starten und `claude --version` mit `imageVersion` des Agent-Plugins vergleichen: stimmt es
 *    nicht, startet der Worker nicht.
 *
 * `networkAllow` der Sandbox kommt aus `PluginHost.permissionsOf(<agent-plugin>)` (plus Zusatz des Betreibers).
 */
export async function prepareWorker(options: StartOptions = {}): Promise<PreparedWorker> {
  const { config, env } = loadWorkerConfig(options.env ?? process.env, options.config);
  const log = options.logger ?? consoleLogger("worker");
  const pluginLogger = options.pluginLogger ?? consoleLogger;

  const bus = new TypedEventBus({ onError: (error, event) => log.error("Abonnent des Event-Bus ist fehlgeschlagen", { event: event.type, message: error instanceof Error ? error.message : String(error) }) });
  const host = new PluginHost({ pluginsDir: config.pluginsDir, secrets: envSecretSource(env), events: bus, logger: pluginLogger });
  const { plugins } = await host.discover();
  const agentPlugin = pick(plugins, config.agentPlugin, "agent", config);
  const sandboxPlugin = pick(plugins, config.sandboxPlugin, "sandbox", config);
  const scmPlugin = pick(plugins, config.scmPlugin, "scm", config);
  // Weitere Agent-Plugins (z. B. codex) lädt der Worker nur, wenn ihre Anmeldung gesetzt ist; sonst läuft er wie bisher.
  // Bedingung: das Plugin deklariert Secrets und mindestens eines ist gesetzt (Alternativen wie Konto oder API-Schlüssel bei gemini); ohne jedes Secret wird es nicht einmal geladen (ein Worker ohne Codex-/Gemini-Konfiguration bleibt unberührt). Ein Plugin, das mehrere Secrets zusammen braucht, meldet das Fehlen selbst über detect().
  const extraAgentPlugins = plugins.filter((p) => {
    const names = p.manifest.permissions.secrets ?? [];
    return p !== agentPlugin && p.manifest.extensionPoint === "agent" && names.length > 0 && names.some((n) => (env[n] ?? "") !== "");
  });
  const skipped = plugins.filter((p) => p !== agentPlugin && p !== sandboxPlugin && p !== scmPlugin && !extraAgentPlugins.includes(p)).map((p) => p.manifest.name);

  const fileConfigs = readPluginConfigs(config.pluginsFile);
  const sandboxConfig: Record<string, unknown> = { ...(fileConfigs[sandboxPlugin.manifest.name] ?? {}) };
  if (supports(sandboxPlugin.manifest, "workDir") && sandboxConfig["workDir"] === undefined) sandboxConfig["workDir"] = config.sandboxWorkDir;
  // Für die Prüfung beim Start darf die Sandbox das Test-Repo des Workers lokal klonen; sonst keine lokalen Repos.
  if (supports(sandboxPlugin.manifest, "localRepoRoots")) {
    const roots = Array.isArray(sandboxConfig["localRepoRoots"]) ? (sandboxConfig["localRepoRoots"] as unknown[]) : [];
    sandboxConfig["localRepoRoots"] = [...roots, config.probeDir];
  }

  const loadedAgent = await host.load(agentPlugin, fileConfigs[agentPlugin.manifest.name] ?? {});
  const loadedSandbox = await host.load(sandboxPlugin, sandboxConfig);
  const loadedScm = await host.load(scmPlugin, fileConfigs[scmPlugin.manifest.name] ?? {});
  const agent = loadedAgent.instance as AgentAdapter;
  const sandbox = loadedSandbox.instance as SandboxProvider;
  const scm = loadedScm.instance as ScmProvider;
  log.info("Plugins geladen", { agent: agentPlugin.manifest.name, sandbox: sandboxPlugin.manifest.name, scm: scmPlugin.manifest.name, nichtGeladen: skipped.length });

  const detected = await agent.detect();
  if (!detected.installed) {
    throw new StartupError(
      `Der Agent ${agent.id} ist nicht einsatzbereit (installed: false, Anmeldung: ${detected.auth}). Bei claude-code fehlt CLAUDE_CODE_OAUTH_TOKEN (claude setup-token, Ablage in ${config.dataDir}/.env).`,
    );
  }
  if (!SKILLS_AGENT_IDS.includes(agent.id)) {
    log.warn("Der Agent setzt skills.* nicht um: Skills aus dem Repo (Entscheidung 0029, Baustein B) werden ignoriert", { agent: agent.id });
  }
  log.info("Agent bereit", { agent: agent.id, version: detected.version, anmeldung: detected.auth });

  const agents = new Map<string, AgentAdapter>([[agent.id, agent]]);
  const loadedPlugins = [{ plugin: agentPlugin, loaded: loadedAgent }];
  for (const extra of extraAgentPlugins) {
    try {
      const loaded = await host.load(extra, fileConfigs[extra.manifest.name] ?? {});
      const adapter = loaded.instance as AgentAdapter;
      const info = await adapter.detect();
      if (!info.installed) {
        log.info("Weiteres Agent-Plugin nicht einsatzbereit (Anmeldung fehlt), nicht geladen", { plugin: extra.manifest.name, agent: adapter.id });
        continue;
      }
      if (agents.has(adapter.id)) {
        log.warn("Zwei Agent-Plugins mit derselben id: das zweite wird nicht benutzt", { plugin: extra.manifest.name, agent: adapter.id });
        continue;
      }
      if (!SKILLS_AGENT_IDS.includes(adapter.id)) log.warn("Der Agent setzt skills.* nicht um: Skills aus dem Repo werden ignoriert", { agent: adapter.id });
      agents.set(adapter.id, adapter);
      loadedPlugins.push({ plugin: extra, loaded });
      log.info("Weiterer Agent bereit", { agent: adapter.id, version: info.version, anmeldung: info.auth });
    } catch (error) {
      log.warn("Weiteres Agent-Plugin konnte nicht geladen werden", { plugin: extra.manifest.name, message: error instanceof Error ? error.message : String(error) });
    }
  }

  const removedOrphans: string[] = [];
  const lister = sandbox as SandboxProvider & { list?: () => Promise<string[]> };
  if (config.cleanupOrphans && typeof lister.list === "function") {
    for (const id of await lister.list()) {
      try {
        await sandbox.destroy(id);
        removedOrphans.push(id);
      } catch (error) {
        log.warn("Verwaiste Sandbox konnte nicht entfernt werden", { sandbox: id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (removedOrphans.length > 0) log.warn("Verwaiste Sandboxes entfernt", { anzahl: removedOrphans.length });
  }

  // Die Version der CLI im Image wird je geladenem Agent-Plugin geprüft (claude --version, codex --version)
  for (const { plugin, loaded } of loadedPlugins) {
    const expected = loaded.config["imageVersion"];
    const program = plugin.manifest.permissions.spawn?.[0];
    if (config.checkImageVersion && typeof expected === "string") {
      await checkImageVersion({ sandbox, expected, probeDir: config.probeDir, log, ...(plugin === agentPlugin || program === undefined ? {} : { command: [program, "--version"] }) });
    } else if (typeof expected !== "string") {
      log.info("Das Agent-Plugin kennt keine imageVersion: keine Prüfung des Sandbox-Images", { plugin: plugin.manifest.name });
    }
  }

  const allowOf = (p: DiscoveredPlugin): string[] => [...new Set([...(host.permissionsOf(p.manifest.name)?.network ?? []), ...config.extraNetworkAllow])];
  const networkAllowByAgent = new Map<string, string[]>();
  for (const [id, adapter] of agents) {
    const entry = loadedPlugins.find((l) => l.loaded.instance === adapter);
    if (entry) networkAllowByAgent.set(id, allowOf(entry.plugin));
  }
  const networkAllow = [...new Set([...networkAllowByAgent.values()].flat())];
  // Namen der Agent-Zugangsdaten je Adapter (`permissions.secrets`): Nur sie übernimmt ein Job aus dem Tresor des Servers (Entscheidung 0048)
  const agentSecretNamesByAgent = new Map<string, string[]>();
  for (const [id, adapter] of agents) {
    const entry = loadedPlugins.find((l) => l.loaded.instance === adapter);
    if (entry) agentSecretNamesByAgent.set(id, [...(host.permissionsOf(entry.plugin.manifest.name)?.secrets ?? [])]);
  }
  const agentSecretNames = [...new Set([...agentSecretNamesByAgent.values()].flat())];
  // Secrets, die der Worker kennt: die der geladenen Plugins laut Manifest (`permissions.secrets`) und das Worker-Token. Nur lesen, nie loggen.
  const secretNames = [...loadedPlugins.map((l) => l.plugin), sandboxPlugin, scmPlugin].flatMap((p) => [...(host.permissionsOf(p.manifest.name)?.secrets ?? [])]);
  const knownSecrets = await buildKnownSecrets({ secretNames, source: envSecretSource(env), workerToken: config.workerToken, log });
  const api = new ServerApi({ baseUrl: config.serverUrl, token: config.workerToken, timeoutMs: config.requestTimeoutMs, ...(options.fetch ? { fetch: options.fetch } : {}) });
  // Wirksame Werte ohne UI: eigene Umgebung/Datei vor Standard. Die UI-Werte holt `WorkerSettings` beim Server (Entscheidung 0019 B).
  const fileTimeout = fileConfigs[agentPlugin.manifest.name]?.["timeoutMs"];
  const pluginMax = loadedAgent.config["timeoutMs"];
  const base: SettingsBase = {
    concurrency: { value: config.concurrency, source: options.config?.concurrency !== undefined || (env["QUINE_WORKER_CONCURRENCY"] ?? "").trim() !== "" ? "env" : "default" },
    timeoutMs: typeof fileTimeout === "number" ? { value: fileTimeout, source: "file" } : { value: DEFAULT_AGENT_TIMEOUT_MS, source: "default" },
    maxTimeoutMs: typeof pluginMax === "number" ? pluginMax : null,
  };
  // Die Meldung enthält die laufenden Jobs; sie kennt nur der Worker, der selbst die Einstellungen braucht (daher der Verweis).
  const self: { worker?: Worker } = {};
  const workerSha = buildSha(env);
  const settings = new WorkerSettings({
    api,
    base,
    log,
    ...(config.workerId ? { workerId: config.workerId } : {}),
    running: () => self.worker?.runningJobs() ?? [],
    disk: async () => self.worker?.diskReport(),
    host: async () => self.worker?.hostReport(),
    cleanup: () => self.worker?.cleanupStats() ?? { removedTotal: 0, failedTotal: 0 },
    ...(workerSha ? { buildSha: workerSha } : {}),
    // Nur gesetzt/nicht gesetzt je Name, nie der Wert (Entscheidung 0048)
    agentSecretsEnv: () => agentSecretNames.filter((n) => (env[n] ?? "") !== ""),
    selfTest: () => runNetSelfTest({ sandbox, networkAllow, probeDir: config.probeDir, log }),
    mcpTest: () => runMcpTest({ api, sandbox, agent, probeDir: config.probeDir, log }),
  });
  const worker = new Worker({
    api,
    settings,
    agent,
    agents,
    networkAllowByAgent,
    agentSecretNamesByAgent,
    sandbox,
    scm,
    scmName: scmPlugin.manifest.name,
    knownSecrets,
    ...(options.git ? { git: options.git } : {}),
    ...(options.gitBuffer ? { gitBuffer: options.gitBuffer } : {}),
    config,
    networkAllow,
    log,
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.onJobFinished ? { onJobFinished: options.onJobFinished } : {}),
  });
  self.worker = worker;
  return { worker, settings, config, host, api, agent, agents, sandbox, scm, networkAllow, skipped, removedOrphans };
}
