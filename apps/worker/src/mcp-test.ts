import type { AgentAdapter, Logger, SandboxProvider, Workspace } from "@quine/plugin-sdk";
import type { ServerApi } from "./api.js";
import { allowlistWithSkipped, describeSkipped, secretsOfServers, toAgentServers, type ResolvedMcpServer } from "./mcp-run.js";
import { makeProbeRepo } from "./probe.js";
import { scrubSecrets } from "./push.js";

/** Zeitgrenze des Testaufrufs insgesamt (Sandbox, Start des Servers, Werkzeugliste) */
export const MCP_TEST_TIMEOUT_MS = 30_000;

type ToolList = { ok: true; tools: { name: string; readOnly: boolean }[] } | { ok: false; error: string };

/** Das Agent-Plugin kann Werkzeuge ohne Agent-Lauf auflisten (`listMcpTools`, ohne Modellkosten); kein Teil des SDK */
interface CanListMcpTools {
  listMcpTools(server: unknown, ws: Workspace, redact?: (text: string) => string, timeoutMs?: number): Promise<ToolList>;
}
const canList = (agent: AgentAdapter): agent is AgentAdapter & CanListMcpTools => typeof (agent as unknown as Partial<CanListMcpTools>).listMcpTools === "function";

const within = async <T>(p: Promise<T>, ms: number): Promise<{ value: T } | undefined> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)));
  try {
    return await Promise.race([p.then((value) => ({ value })), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * „Verbindung testen“ (Entscheidung 0037, Abschnitt 5): holt höchstens einen Auftrag vom Server (mit aufgelösten Werten, einmal), startet kurz
 * eine Sandbox nur mit den Hosts des Servers, listet die Werkzeuge (initialize + tools/list über das Agent-Plugin, ohne Agent-Lauf) und meldet
 * Liste (mit `readOnlyHint`) oder Fehler (gekürzt, ohne Geheimnisse). Gibt zurück, ob ein Auftrag bearbeitet wurde.
 */
export async function runMcpTest(options: {
  api: Pick<ServerApi, "claimMcpTest" | "reportMcpTest">;
  sandbox: SandboxProvider;
  agent: AgentAdapter;
  probeDir: string;
  log: Logger;
  timeoutMs?: number;
}): Promise<boolean> {
  const { api, sandbox, agent, log } = options;
  const total = options.timeoutMs ?? MCP_TEST_TIMEOUT_MS;
  const request = await api.claimMcpTest();
  if (!request) return false;
  const server: ResolvedMcpServer = request.server;
  const values = secretsOfServers([server]).flatMap((s) => s.values);
  const clean = (text: string): string => scrubSecrets(text, values).replace(/\s+/g, " ").slice(0, 300);
  const started = Date.now();
  const remaining = (): number => Math.max(1, total - (Date.now() - started));
  // Hosts, die die Sandbox nicht annimmt (IP, localhost, Name ohne Domain), fallen heraus und erscheinen als Warnung statt als Sandbox-Fehler
  const { allow, skipped } = allowlistWithSkipped([], [server]);
  const warnings = describeSkipped(skipped);
  let result: ToolList;
  let sandboxId: string | undefined;
  let creating: ReturnType<SandboxProvider["create"]> | undefined;
  let repo: Awaited<ReturnType<typeof makeProbeRepo>> | undefined;
  try {
    if (!canList(agent)) throw new Error("Das Agent-Plugin kann keine MCP-Werkzeuge auflisten");
    const spec = toAgentServers([server])[server.id];
    if (spec === undefined) throw new Error("Der Server ist unvollständig");
    const { tools: _tools, ...bare } = spec;
    repo = await makeProbeRepo(options.probeDir);
    creating = sandbox.create({ repoUrl: repo.path, branch: "quine/mcp-test", networkAllow: allow }).then((ws) => {
      sandboxId = ws.id;
      return ws;
    });
    const created = await within(creating, remaining());
    if (!created) result = { ok: false, error: "Zeitüberschreitung beim Start der Sandbox" };
    else {
      const listed = await within(agent.listMcpTools(bare, created.value, clean, remaining()), remaining() + 2000);
      result = listed ? listed.value : { ok: false, error: "Zeitüberschreitung" };
    }
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (sandboxId !== undefined) await sandbox.destroy(sandboxId).catch((e: unknown) => log.warn("Sandbox des MCP-Testaufrufs konnte nicht entfernt werden", { message: clean(e instanceof Error ? e.message : String(e)) }));
    else if (creating) void creating.then((ws) => sandbox.destroy(ws.id)).catch(() => undefined);
    repo?.remove();
  }
  const body = { ...(result.ok ? { ok: true, tools: result.tools } : { ok: false, error: clean(result.error) }), ...(warnings.length > 0 ? { warnings } : {}) };
  log.info("MCP-Testaufruf beendet", { server: server.id, ok: body.ok, tools: result.ok ? result.tools.length : undefined });
  await api.reportMcpTest(request.id, body).catch((e: unknown) => log.warn("Ergebnis des MCP-Testaufrufs konnte nicht gemeldet werden", { message: clean(e instanceof Error ? e.message : String(e)) }));
  return true;
}
