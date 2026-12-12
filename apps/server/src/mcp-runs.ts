import { randomUUID } from "node:crypto";
import { ApiError } from "./errors.js";
import type { McpStore, ResolvedMcpServer } from "./mcp-servers.js";

/**
 * Abgabe der MCP-Server und Geheimnisse je Lauf (Entscheidung 0037, Abschnitte 3 und 5): `register` beim claim, `handout` genau einmal
 * je Lauf für den Job mit gültigem Sperr-Token (zweiter Abruf: 409). Dazu die Testaufrufe („Verbindung testen“).
 */
export class McpRuns {
  /** Job → Projekt und Server-IDs; Eintrag wird beim Abruf verbraucht */
  private readonly pending = new Map<string, { projectId: string; ids: string[] }>();
  private readonly handed = new Set<string>();

  constructor(private readonly store: McpStore) {}

  register(jobId: string, projectId: string, ids: readonly string[]): void {
    if (this.pending.size > 1000) this.pending.clear();
    this.pending.set(jobId, { projectId, ids: [...ids] });
    this.handed.delete(jobId);
  }

  /** Gibt die Server dieses Jobs mit aufgelösten Geheimnissen heraus; ein zweiter Abruf ist ein Fehler (409) */
  async handout(jobId: string): Promise<ResolvedMcpServer[]> {
    if (this.handed.has(jobId)) throw new ApiError(409, "mcp_already_handed", "Die MCP-Server dieses Laufs wurden schon abgegeben");
    const entry = this.pending.get(jobId);
    if (!entry) return [];
    this.pending.delete(jobId);
    this.handed.add(jobId);
    if (this.handed.size > 1000) this.handed.clear();
    return this.store.resolveForRun(entry.projectId, entry.ids);
  }
}

export interface McpTestResult {
  ok: boolean;
  tools?: { name: string; readOnly: boolean }[];
  error?: string;
  /** Hinweise zum Testaufruf (z. B. Hosts, die die Sandbox nicht unterstützt); nie Werte */
  warnings?: string[];
  finishedAt: string;
}

export interface McpTestRequest {
  id: string;
  projectId: string;
  serverId: string;
  requestedAt: string;
  status: "pending" | "running" | "done";
  result?: McpTestResult;
}

/** Testaufrufe: der Server legt einen Auftrag an, ein Worker holt ihn (mit aufgelösten Geheimnissen, einmal) und meldet das Ergebnis */
export class McpTests {
  private readonly requests = new Map<string, McpTestRequest>();

  constructor(private readonly deps: { store: McpStore; now: () => Date }) {}

  request(projectId: string, serverId: string): McpTestRequest {
    for (const r of this.requests.values()) if (r.projectId === projectId && r.serverId === serverId && r.status !== "done") return r;
    if (this.requests.size > 200) for (const [k, r] of this.requests) if (r.status === "done") this.requests.delete(k);
    const req: McpTestRequest = { id: randomUUID(), projectId, serverId, requestedAt: this.deps.now().toISOString(), status: "pending" };
    this.requests.set(req.id, req);
    return req;
  }

  hasPending(): boolean {
    return [...this.requests.values()].some((r) => r.status === "pending");
  }

  /** Letzter Auftrag zu einem Server (neuester zuerst) */
  last(projectId: string, serverId: string): McpTestRequest | undefined {
    return [...this.requests.values()].filter((r) => r.projectId === projectId && r.serverId === serverId).sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1))[0];
  }

  /** Nächster offener Auftrag mit aufgelöstem Server; Aufträge für gelöschte oder unvollständige Server enden mit Fehler */
  async claim(): Promise<{ id: string; server: ResolvedMcpServer } | undefined> {
    for (const r of this.requests.values()) {
      if (r.status !== "pending") continue;
      r.status = "running";
      const server = (await this.deps.store.list(r.projectId)).find((s) => s.id === r.serverId);
      if (!server) {
        this.finish(r, { ok: false, error: "Der Server existiert nicht mehr" });
        continue;
      }
      try {
        return { id: r.id, server: await this.deps.store.resolveOne(r.projectId, server) };
      } catch {
        this.finish(r, { ok: false, error: "Geheimnisse nicht verfügbar (Tresor oder QUINE_SECRETS_KEY prüfen)" });
      }
    }
    return undefined;
  }

  complete(id: string, result: { ok: boolean; tools?: { name: string; readOnly: boolean }[]; error?: string; warnings?: string[] }): boolean {
    const r = this.requests.get(id);
    if (!r || r.status !== "running") return false;
    this.finish(r, result);
    return true;
  }

  private finish(r: McpTestRequest, result: { ok: boolean; tools?: { name: string; readOnly: boolean }[]; error?: string; warnings?: string[] }): void {
    r.status = "done";
    r.result = { ok: result.ok, ...(result.tools === undefined ? {} : { tools: result.tools.slice(0, 500) }), ...(result.error === undefined ? {} : { error: result.error.slice(0, 300) }), ...(result.warnings === undefined || result.warnings.length === 0 ? {} : { warnings: result.warnings.slice(0, 20).map((w) => w.slice(0, 300)) }), finishedAt: this.deps.now().toISOString() };
  }
}
