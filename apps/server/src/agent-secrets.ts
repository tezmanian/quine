import type { Logger } from "@quine/plugin-sdk";
import { MIN_SECRET_LENGTH, maskingValuesOf } from "./transfer/secrets.js";
import { AGENTS_SCOPE, MAX_SECRET_LENGTH, VaultError, type SecretsVault } from "./secrets-vault.js";

/**
 * Zugangsdaten der Coding-Agenten aus dem Tresor (Entscheidung 0048, Baustein A).
 *
 * - Ablage: globaler Bereich `agents`, Überschreibung je Projekt im Projekt-Bereich unter demselben Namen. Die Namen sind die
 *   `permissions.secrets` der Agent-Plugins; es gibt keine zweite Liste.
 * - Ausgabe nur beim Claim, nur für die Namen des Plugins dieses Jobs, nur bei sicherem Transport und eingeschalteter Einstellung.
 *   Rangfolge: Projekt, `agents`; `.env` bleibt beim Worker (Rückfall, wenn nichts ausgegeben wird).
 * - Rotierende Werte (`ROTATING_SECRETS`, z. B. Codex `auth.json`): höchstens ein Job je Zugang gleichzeitig; der Worker gibt den
 *   erneuerten Wert einmal je Lauf zurück, der Server übernimmt ihn nur mit der beim Claim genannten Version.
 *
 * Werte stehen nie in Logs, Audit, Fehlermeldungen oder Antworten außer im Claim selbst.
 */

/** Namen, die sich beim Lauf erneuern und deshalb zurückgegeben werden müssen (Entscheidung 0048, Abschnitt 3; für weitere Agenten hier ergänzen) */
export const ROTATING_SECRETS: readonly string[] = ["CODEX_AUTH_JSON"];
export const isRotating = (name: string): boolean => ROTATING_SECRETS.includes(name);

/** Fähigkeit des Workers (Header `x-quine-capabilities`): Er versteht `agentSecrets` im Claim */
export const AGENT_SECRETS_CAPABILITY = "agent-secrets";
/** Standardplugin eines Agenten ohne Angabe (siehe `agents.ts`) */
const DEFAULT_AGENT_PLUGIN = "claude-code";

export type AgentSecretSource = "project" | "global";

/** Ein ausgegebener Wert (nur im Claim) */
export interface AgentSecretGrant {
  name: string;
  value: string;
  version: number;
  scope: AgentSecretSource;
  rotating: boolean;
}

/** Hinweis, dass ein Name nicht ausgegeben wurde: nur Name und Grund, nie ein Wert */
export interface AgentSecretSkipped {
  name: string;
  reason: "transport" | "busy" | "vault";
}

export interface TransportCheck {
  ok: boolean;
  reason?: "plain_http" | "proxy_plain_http";
}

// ---- Transport ----------------------------------------------------------------------------------

export interface TransportInput {
  /** Schema der Anfrage laut URL (`http:` oder `https:`) */
  protocol: string;
  /** Wert des Headers `Host` */
  host: string | undefined;
  /** `X-Forwarded-Proto` und ob die Anfrage über einen Proxy kam (`X-Forwarded-For`/`-Proto` vorhanden); `forwarded` wird immer ausgewertet, `forwardedProto` als Beleg für https nur mit `trustProxy` */
  forwardedProto?: string | undefined;
  forwarded?: boolean;
  trustProxy: boolean;
}

/** Rechnername ohne Port und eckige Klammern, klein geschrieben */
export function hostnameOf(host: string | undefined): string {
  const text = (host ?? "").trim().toLowerCase();
  if (text.startsWith("[")) return text.slice(1, text.indexOf("]") < 0 ? undefined : text.indexOf("]"));
  const colons = text.split(":").length - 1;
  return colons === 1 ? text.slice(0, text.indexOf(":")) : text;
}

const isLoopback = (name: string): boolean => name === "localhost" || name === "::1" || /^127(?:\.\d{1,3}){3}$/.test(name);

/**
 * Darf der Wert über diese Verbindung ausgegeben werden? https (hinter `trustProxy` auch laut `X-Forwarded-Proto`) oder der Worker
 * spricht den Server unter Loopback bzw. einem Namen der Liste an. Kam die Anfrage erkennbar über einen Proxy (Header vorhanden, auch
 * ohne `trustProxy`) und ist nicht https, gilt nie Loopback oder die Liste.
 */
export function checkTransport(input: TransportInput, allowPlainHttpHosts: readonly string[]): TransportCheck {
  if (input.trustProxy) {
    const proto = (input.forwardedProto ?? "").split(",")[0]?.trim().toLowerCase();
    if (proto === "https") return { ok: true };
    if (proto !== undefined && proto !== "") return { ok: false, reason: "proxy_plain_http" };
  }
  // Proxy-Hinweise sperren die Klartext-Ausnahme immer (auch ohne trustProxy): Sie können den Zugriff nur einschränken, nie erweitern.
  if (input.forwarded === true && input.protocol !== "https:") return { ok: false, reason: "proxy_plain_http" };
  if (input.protocol === "https:") return { ok: true };
  const name = hostnameOf(input.host);
  if (name !== "" && (isLoopback(name) || allowPlainHttpHosts.map((h) => h.toLowerCase()).includes(name))) return { ok: true };
  return { ok: false, reason: "plain_http" };
}

// ---- Prüfung der Rückgabe -----------------------------------------------------------------------

export type RefreshRejection = "not_json" | "bad_shape" | "too_large" | "known_secret";
export type RefreshCheck = { ok: true; value: string } | { ok: false; code: RefreshRejection };

const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/**
 * Prüft einen zurückgegebenen Wert: Größe, gültiges JSON, Form von `auth.json` (Objekt mit `tokens.access_token` und
 * `tokens.refresh_token`) und die Secret-Prüfung gegen die bekannten Server-Secrets (`known`). Gespeichert wird die einzeilige Form.
 * Liefert nur einen Code, nie den Wert.
 */
export function checkRefreshedValue(raw: string, known: readonly string[]): RefreshCheck {
  if (raw.length > MAX_SECRET_LENGTH * 4) return { ok: false, code: "too_large" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: "not_json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, code: "bad_shape" };
  const tokens = (parsed as Record<string, unknown>)["tokens"];
  if (tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) return { ok: false, code: "bad_shape" };
  const t = tokens as Record<string, unknown>;
  if (!nonEmptyString(t["access_token"]) || !nonEmptyString(t["refresh_token"])) return { ok: false, code: "bad_shape" };
  const value = JSON.stringify(parsed);
  if (value.length > MAX_SECRET_LENGTH) return { ok: false, code: "too_large" };
  for (const secret of known) {
    if (secret.length >= MIN_SECRET_LENGTH && (raw.includes(secret) || value.includes(secret))) return { ok: false, code: "known_secret" };
  }
  return { ok: true, value };
}

/** Wert zum Speichern: JSON einzeilig (Einfügen aus einer Datei mit Zeilenumbrüchen), sonst unverändert */
export function normalizeValue(raw: string): string {
  const text = raw.trim();
  if (!text.startsWith("{")) return text;
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}

// ---- Dienst -------------------------------------------------------------------------------------

export interface AgentSecretsDeps {
  vault: SecretsVault;
  log: Logger;
  /** Einstellung `agentSecrets.enabled` */
  enabled: () => boolean;
  /** Einstellung `agentSecrets.allowPlainHttpHosts` (Rechnernamen) */
  allowPlainHttpHosts: () => readonly string[];
  /** `permissions.secrets` der Agent-Plugins: Plugin-Kennung (`codex`) → Namen; ohne Angabe alle Plugins */
  declared: (plugin?: string) => readonly { plugin: string; names: readonly string[] }[];
  /** Die lebende Liste bekannter Secrets des Servers (Schwärzung); Werte der Jobs kommen für die Dauer des Jobs hinein und gehen wieder heraus */
  known: string[];
  /** Hält der Job noch seine Sperre? (für die Freigabe nach Absturz des Workers) */
  jobLive: (jobId: string) => Promise<boolean>;
}

interface Granted {
  scope: AgentSecretSource;
  /** Bereich im Tresor: `agents` oder die Projekt-ID */
  vaultScope: string;
  version: number;
  rotating: boolean;
  returned: boolean;
  /** Der Wert wurde inzwischen per API gesetzt oder gelöscht: die Rückgabe ist veraltet */
  invalidated?: boolean;
}

interface JobRecord {
  projectId: string;
  grants: Map<string, Granted>;
  /** Was für die Schwärzung in `known` eingetragen wurde (zum Entfernen) */
  masked: string[];
}

export type RefreshOutcome =
  | { status: "applied"; version: number; scope: AgentSecretSource; projectId: string }
  | { status: "stale" | "unchanged"; scope: AgentSecretSource; projectId: string }
  | { status: "rejected"; code: RefreshRejection; scope: AgentSecretSource; projectId: string };

/** Fehler der Rückgabe mit HTTP-Status (ohne Wert in der Meldung) */
export class AgentSecretError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AgentSecretError";
  }
}

export class AgentSecrets {
  private readonly jobs = new Map<string, JobRecord>();
  /** Sperre je Zugang (Bereich und Name) für rotierende Werte → Job */
  private readonly locks = new Map<string, string>();
  /** Meldung der Worker: Namen, die in deren Umgebung (`.env`) gesetzt sind, je Worker */
  private readonly envReports = new Map<string, Set<string>>();

  constructor(private readonly deps: AgentSecretsDeps) {}

  allowedHosts(): readonly string[] {
    return this.deps.allowPlainHttpHosts();
  }

  isEnabled(): boolean {
    return this.deps.enabled();
  }

  /** Ist der Wert einer der Werte, die gerade an Jobs ausgegeben sind? (gehört nicht zu den fremden Secrets des Servers) */
  isMasked(value: string): boolean {
    return this.allMasked().includes(value);
  }

  /** Alle Namen aus den Manifesten der Agent-Plugins, je Name die Plugins (sortiert) */
  declaredNames(): { name: string; plugins: string[]; rotating: boolean }[] {
    const byName = new Map<string, Set<string>>();
    for (const d of this.deps.declared()) for (const name of d.names) (byName.get(name) ?? byName.set(name, new Set()).get(name)!).add(d.plugin);
    return [...byName.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, plugins]) => ({ name, plugins: [...plugins].sort(), rotating: isRotating(name) }));
  }

  isDeclared(name: string): boolean {
    return this.declaredNames().some((d) => d.name === name);
  }

  /** Meldung eines Workers, welche der deklarierten Namen in seiner Umgebung gesetzt sind (nur Namen) */
  noteEnv(workerId: string, names: readonly string[]): void {
    if (this.envReports.size > 200 && !this.envReports.has(workerId)) this.envReports.clear();
    this.envReports.set(workerId, new Set(names));
  }

  /** `.env` laut Meldung: gesetzt bei mindestens einem Worker, nicht gesetzt, oder unbekannt (kein Worker meldet es) */
  envState(name: string): "set" | "unset" | "unknown" {
    if (this.envReports.size === 0) return "unknown";
    for (const names of this.envReports.values()) if (names.has(name)) return "set";
    return "unset";
  }

  /** Gesetzte Werte im Tresor (jeder Bereich) für die Prüfung des Exports; ohne Schlüssel leer */
  async vaultKnown(): Promise<{ name: string; value: string }[]> {
    if (!this.deps.vault.available()) return [];
    try {
      return await this.deps.vault.valuesOf(this.declaredNames().map((d) => d.name));
    } catch {
      return [];
    }
  }

  private async resolve(projectId: string, name: string): Promise<{ scope: AgentSecretSource; vaultScope: string; value: string; version: number } | undefined> {
    for (const [scope, vaultScope] of [["project", projectId], ["global", AGENTS_SCOPE]] as const) {
      const found = await this.deps.vault.resolveWithVersion(vaultScope, name);
      if (found !== undefined && found.value.trim() !== "") return { scope, vaultScope, value: found.value, version: found.version };
    }
    return undefined;
  }

  /**
   * Werte für den Claim eines Jobs. Ohne Einstellung, Schlüssel oder Fähigkeit des Workers: nichts. Bei unsicherem Transport: nichts,
   * aber `skipped` nennt die Namen, die es gäbe. Wirft nie.
   */
  async issue(input: { jobId: string; projectId: string; plugin: string | undefined; capable: boolean; transport: TransportCheck }): Promise<{ grants: AgentSecretGrant[]; skipped: AgentSecretSkipped[] }> {
    const out = { grants: [] as AgentSecretGrant[], skipped: [] as AgentSecretSkipped[] };
    if (!this.deps.enabled() || !input.capable || !this.deps.vault.available()) return out;
    try {
      await this.sweep();
      const names = [...new Set(this.deps.declared(input.plugin ?? DEFAULT_AGENT_PLUGIN).flatMap((d) => d.names))];
      const record: JobRecord = { projectId: input.projectId, grants: new Map(), masked: [] };
      for (const name of names) {
        const found = await this.resolve(input.projectId, name);
        if (found === undefined) continue; // Rückfall: `.env` des Workers
        if (!input.transport.ok) {
          out.skipped.push({ name, reason: "transport" });
          continue;
        }
        const rotating = isRotating(name);
        if (rotating) {
          const key = `${found.vaultScope}|${name}`;
          const holder = this.locks.get(key);
          if (holder !== undefined && holder !== input.jobId && (await this.deps.jobLive(holder))) {
            out.skipped.push({ name, reason: "busy" });
            continue;
          }
          this.locks.set(key, input.jobId);
        }
        record.grants.set(name, { scope: found.scope, vaultScope: found.vaultScope, version: found.version, rotating, returned: false });
        this.mask(record, found.value);
        out.grants.push({ name, value: found.value, version: found.version, scope: found.scope, rotating });
      }
      if (record.grants.size > 0) this.jobs.set(input.jobId, record);
    } catch (error) {
      // Nie der Wert: nur Art des Fehlers
      this.deps.log.warn("Zugangsdaten der Agenten konnten nicht ausgegeben werden", { code: error instanceof VaultError ? error.code : "unbekannt" });
      for (const g of out.grants) out.skipped.push({ name: g.name, reason: "vault" });
      this.release(input.jobId);
      out.grants = [];
    }
    return out;
  }

  private mask(record: JobRecord, value: string): void {
    for (const v of maskingValuesOf(value)) {
      this.deps.known.push(v);
      record.masked.push(v);
    }
  }

  /** Gibt Sperren und Schwärzungswerte des Jobs frei (complete, fail, Ablauf) */
  release(jobId: string): void {
    const record = this.jobs.get(jobId);
    this.jobs.delete(jobId);
    for (const [key, holder] of this.locks) if (holder === jobId) this.locks.delete(key);
    for (const v of record?.masked ?? []) {
      const i = this.deps.known.lastIndexOf(v);
      if (i >= 0) this.deps.known.splice(i, 1);
    }
  }

  /** Wirft Aufzeichnungen von Jobs weg, deren Sperre abgelaufen ist (Worker abgestürzt) */
  private async sweep(): Promise<void> {
    for (const id of [...this.jobs.keys(), ...this.locks.values()]) {
      if (!(await this.deps.jobLive(id))) this.release(id);
    }
  }

  /** Ein Wert wurde per API gesetzt oder gelöscht: offene Rückgaben mit der alten Version sind hinfällig */
  invalidate(vaultScope: string, name: string): void {
    for (const record of this.jobs.values()) {
      const g = record.grants.get(name);
      if (g !== undefined && g.vaultScope === vaultScope) g.invalidated = true;
    }
  }

  /** Was der Job bekommen hat (nur Namen), z. B. für Tests und die Rückgabe */
  grantedNames(jobId: string): string[] {
    return [...(this.jobs.get(jobId)?.grants.keys() ?? [])];
  }

  /**
   * Rückgabe eines erneuerten Werts (nach Prüfung des Job-Tokens durch den Aufrufer). Nur rotierende Namen, nur für diesen Job
   * ausgegebene, einmal je Lauf. `known`: bekannte Server-Secrets ohne die Werte dieses Dienstes.
   */
  async accept(input: { jobId: string; name: string; value: string; version: number; actor: string }): Promise<RefreshOutcome> {
    const record = this.jobs.get(input.jobId);
    const grant = record?.grants.get(input.name);
    if (record === undefined || grant === undefined || !grant.rotating) throw new AgentSecretError(409, "agent_secret_not_issued", "Dieser Name wurde diesem Job nicht zur Rückgabe ausgegeben");
    if (grant.returned) throw new AgentSecretError(409, "agent_secret_already_returned", "Der Wert wurde in diesem Lauf schon zurückgegeben");
    if (input.version !== grant.version) throw new AgentSecretError(400, "agent_secret_version", "Die Version passt nicht zu der beim Claim genannten");
    const base = { scope: grant.scope, projectId: record.projectId };
    if (grant.invalidated) {
      grant.returned = true;
      return { status: "stale", ...base };
    }
    const own = new Set(this.allMasked());
    const server = this.deps.known.filter((v) => !own.has(v));
    const others = (await this.vaultKnown()).filter((k) => k.name !== input.name).map((k) => k.value);
    const check = checkRefreshedValue(input.value, [...server, ...others]);
    if (!check.ok) {
      grant.returned = true;
      return { status: "rejected", code: check.code, ...base };
    }
    grant.returned = true;
    let result;
    try {
      result = await this.deps.vault.compareAndSet(grant.vaultScope, input.name, grant.version, check.value, input.actor);
    } catch (error) {
      grant.returned = false;
      throw error instanceof VaultError ? new AgentSecretError(error.code === "invalid" ? 400 : 503, error.code === "no_key" ? "secrets_unavailable" : `secrets_${error.code}`, error.message) : error;
    }
    if (!result.applied) return { status: result.reason, ...base };
    // Alt- und Neuwert gelten bis zum Laufende als bekannt (Schwärzung)
    this.mask(record, check.value);
    return { status: "applied", version: result.version, ...base };
  }

  private allMasked(): string[] {
    return [...this.jobs.values()].flatMap((r) => r.masked);
  }
}
