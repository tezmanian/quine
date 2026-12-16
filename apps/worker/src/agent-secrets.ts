import type { AgentSecretGrant, AgentSecretReturnReply } from "./api.js";
import { HttpError, NetworkError } from "./api.js";
import { MIN_SECRET_LENGTH, formsOf, type NamedSecret } from "./secrets.js";

/**
 * Zugangsdaten der Coding-Agenten aus dem Tresor des Servers (Entscheidung 0048, Baustein B).
 *
 * - Die Werte kommen beim Claim und leben nur im Speicher dieses Jobs: nie auf der Platte, nie im Log, nie in Prompt, Ereignissen
 *   oder Export. `AgentCredentials` hat bewusst keine Darstellung als Text oder JSON, die Werte enthält.
 * - Weitergegeben wird nur, was das Agent-Plugin des Jobs in `permissions.secrets` deklariert, und nur über `AgentTask.credentials`
 *   (lokale Erweiterung, das SDK bleibt unverändert) an den Agent-Prozess.
 * - Alle Formen der Werte (auch die Einzelwerte aus JSON wie `refresh_token`) gelten als bekannte Secrets (Push-Prüfung, Maskierung).
 *   Erneuert der Agent einen Wert, gelten Alt- und Neuwert bis zum Ende des Jobs.
 * - Rotierende Werte (Codex `auth.json`) gibt der Worker einmal je Job zurück, nur bei Änderung.
 */

/** Was das Agent-Plugin im `AgentTask` sieht (lokale Erweiterung von `AgentTask`) */
export interface AgentCredentialsView {
  /** Name aus `permissions.secrets` → aktueller Wert; nicht aufzählbar, damit nichts den Wert versehentlich serialisiert */
  readonly values: Readonly<Record<string, string>>;
  /** Das Plugin meldet einen von der CLI erneuerten Wert (z. B. neues `auth.json`); der Worker gibt ihn am Jobende zurück */
  refreshed(name: string, value: string): void;
}

interface Entry {
  initial: string;
  current: string;
  version: number;
  rotating: boolean;
}

export class AgentCredentials {
  private entries = new Map<string, Entry>();
  /** Alle Werte, die der Job je kannte (Alt- und Neuwerte), für `known()` */
  private seen = new Map<string, Set<string>>();
  private disposed = false;

  /** `declared`: Namen aus `permissions.secrets` des Agent-Plugins dieses Jobs (ohne Angabe wird nichts übernommen) */
  constructor(private readonly declared: readonly string[] | undefined) {}

  /** Übernimmt die Werte aus dem Claim, soweit das Plugin den Namen deklariert. Gibt die Namen zurück (nie Werte). */
  adopt(grants: readonly AgentSecretGrant[]): { adopted: { name: string; scope: string }[]; ignored: string[] } {
    const adopted: { name: string; scope: string }[] = [];
    const ignored: string[] = [];
    if (this.disposed) return { adopted, ignored: grants.map((g) => g.name) };
    for (const g of grants) {
      if (!(this.declared ?? []).includes(g.name) || typeof g.value !== "string" || g.value === "") {
        ignored.push(g.name);
        continue;
      }
      this.entries.set(g.name, { initial: g.value, current: g.value, version: g.version, rotating: g.rotating });
      this.remember(g.name, g.value);
      adopted.push({ name: g.name, scope: g.scope });
    }
    return { adopted, ignored };
  }

  /** Gibt es übernommene Werte? */
  get active(): boolean {
    return this.entries.size > 0;
  }

  /** Sicht für den Agent-Prozess (`AgentTask.credentials`); `undefined`, wenn nichts übernommen wurde */
  view(): AgentCredentialsView | undefined {
    if (this.disposed || this.entries.size === 0) return undefined;
    const values: Record<string, string> = {};
    for (const [name, e] of this.entries) values[name] = e.current;
    const view = { refreshed: (name: string, value: string): void => this.update(name, value) };
    // Nicht aufzählbar und ohne JSON-Form: `JSON.stringify`, Spread und `util.inspect` zeigen den Wert nie
    Object.defineProperty(view, "values", { value: Object.freeze(values), enumerable: false });
    Object.defineProperty(view, "toJSON", { value: () => undefined, enumerable: false });
    return view as AgentCredentialsView;
  }

  /** Nimmt einen erneuerten Wert auf (Folgeläufe nutzen ihn); Alt- und Neuwert bleiben bis Jobende bekannt. Unbekannte Namen entfallen. */
  update(name: string, value: string): void {
    const e = this.entries.get(name);
    if (this.disposed || e === undefined || value === "") return;
    e.current = value;
    this.remember(name, value);
  }

  private remember(name: string, value: string): void {
    const set = this.seen.get(name) ?? new Set<string>();
    set.add(value);
    this.seen.set(name, set);
  }

  /**
   * Bekannte Secrets (Name = Name des Zugangs, nie der Wert): alle Formen (`formsOf`: Kodierungen und Einzelwerte aus JSON) aller
   * Werte, die der Job kannte. Der Server liefert Einzelwerte nicht getrennt; sie werden hier abgeleitet.
   */
  known(): NamedSecret[] {
    const out: NamedSecret[] = [];
    for (const [name, values] of this.seen) {
      const forms = new Set<string>();
      for (const raw of values) {
        if (raw.length < MIN_SECRET_LENGTH) continue;
        for (const form of formsOf(name, raw)) forms.add(form);
      }
      if (forms.size > 0) out.push({ name, values: [...forms].sort((a, b) => b.length - a.length) });
    }
    return out;
  }

  /** Rotierende Werte, die sich gegenüber dem Ausgangswert dieses Jobs geändert haben (nur diese gehen zurück) */
  changed(): { name: string; value: string; version: number }[] {
    if (this.disposed) return [];
    return [...this.entries].filter(([, e]) => e.rotating && e.current !== e.initial).map(([name, e]) => ({ name, value: e.current, version: e.version }));
  }

  /** Verwirft alle Werte (Jobende, auch bei Fehler und Abbruch). Danach gibt es keine Sicht und keine bekannten Secrets mehr. */
  dispose(): void {
    this.disposed = true;
    for (const e of this.entries.values()) {
      e.initial = "";
      e.current = "";
    }
    this.entries.clear();
    this.seen.clear();
  }

  toString(): string {
    return "AgentCredentials";
  }

  toJSON(): { names: string[] } {
    return { names: [...this.entries.keys()] };
  }
}

/** Ergebnis der Rückgabe eines erneuerten Werts: nur Namen und Gründe, nie ein Wert */
export type ReturnOutcome =
  | { name: string; status: "applied" }
  | { name: string; status: "stale" }
  | { name: string; status: "unchanged" }
  | { name: string; status: "failed"; reason: string };

export interface ReturnOptions {
  /** Wartezeiten zwischen den Versuchen in ms (Standard 1 s, 5 s, 15 s: bis zu vier Versuche) */
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_RETURN_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000];

/** Netzfehler, Server-Fehler (5xx) und Drosselung lohnen eine Wiederholung; alles andere (400, 404, 409) nicht */
function retryable(error: unknown): boolean {
  if (error instanceof NetworkError) return true;
  return error instanceof HttpError && (error.status >= 500 || error.status === 429);
}

/** Grund eines Fehlschlags ohne Wert und ohne Text des Servers: nur Status oder Art */
function reasonOf(error: unknown): string {
  if (error instanceof HttpError) return `HTTP ${error.status} (${error.code.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60)})`;
  if (error instanceof NetworkError) return "Server nicht erreichbar";
  return "unerwarteter Fehler";
}

/**
 * Gibt die erneuerten Werte (je Name einmal) an den Server zurück, mit Wiederholungen im Speicher (Entscheidung 0048, offener Punkt 6).
 * Wirft nie; die Ergebnisse tragen keine Werte.
 */
export async function returnRefreshed(
  credentials: AgentCredentials,
  send: (body: { name: string; value: string; version: number }) => Promise<AgentSecretReturnReply>,
  options: ReturnOptions = {},
): Promise<ReturnOutcome[]> {
  const delays = options.delaysMs ?? DEFAULT_RETURN_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const out: ReturnOutcome[] = [];
  for (const item of credentials.changed()) {
    let outcome: ReturnOutcome | undefined;
    for (let attempt = 0; outcome === undefined; attempt++) {
      try {
        const reply = await send(item);
        if (reply.applied) outcome = { name: item.name, status: "applied" };
        else if (reply.reason === "stale") outcome = { name: item.name, status: "stale" };
        else if (reply.reason === "unchanged") outcome = { name: item.name, status: "unchanged" };
        else outcome = { name: item.name, status: "failed", reason: "vom Server nicht übernommen" };
      } catch (error) {
        const wait = delays[attempt];
        if (wait === undefined || !retryable(error)) outcome = { name: item.name, status: "failed", reason: reasonOf(error) };
        else await sleep(wait);
      }
    }
    out.push(outcome);
  }
  return out;
}
