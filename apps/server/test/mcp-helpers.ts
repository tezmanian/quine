import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createMcpApp } from "../src/mcp-app.js";
import type { Hono } from "hono";
import { asSession, authFakeState, loginAs, setup, type Harness, type SetupOptions } from "./helpers.js";

export interface Person {
  id: string;
  session: string;
}

export interface McpHarness {
  h: Harness;
  mcp: Hono;
  ada: Person; // admin
  bob: Person; // member
  carol: Person; // viewer
  /** Legt über die REST-API ein Token an und gibt das Klartext-Token zurück. */
  token(person: Person, body?: Record<string, unknown>): Promise<{ token: string; id: string }>;
  /** Ruft `/mcp` mit JSON-RPC auf (ohne Token-Header, wenn `token` leer ist). */
  rpc(token: string | undefined, method: string, params?: unknown, headers?: Record<string, string>): Promise<{ status: number; json: any; res: Response }>;
  /** `tools/call`; liefert den ausgepackten Inhalt (`data`) bzw. die Fehlerantwort. */
  call(token: string, name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; body: any; text: string }>;
  enable(): Promise<void>;
}

/** Server mit auth-Plugin, drei Benutzern (admin, member, viewer) und eingeschaltetem MCP-Zugang. */
export async function mcpSetup(options: SetupOptions = {}, enabled = true, now?: () => number): Promise<McpHarness> {
  const h = await setup({ auth: { allowedUsers: ["ada", "bob", "carol"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" }, ...options });
  Object.assign(authFakeState().accounts, {
    ada: { subject: "1", login: "ada" },
    bob: { subject: "2", login: "bob" },
    carol: { subject: "3", login: "carol" },
  });
  const person = async (key: string): Promise<Person> => {
    const r = (await loginAs(h, key)).json;
    return { id: r.user.id, session: r.sessionToken };
  };
  const ada = await person("ada");
  const bob = await person("bob");
  const carol = await person("carol");
  await h.quine.storage.auth?.users.update(bob.id, { role: "member" });
  const mcp = createMcpApp(h.quine, now);
  let rpcId = 0;
  const rpc: McpHarness["rpc"] = async (token, method, params, headers = {}) => {
    const res = await mcp.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params === undefined ? {} : { params }) }),
    });
    const text = await res.text();
    let json: any;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json, res };
  };
  const m: McpHarness = {
    h,
    mcp,
    ada,
    bob,
    carol,
    async token(p, body = { name: "test" }) {
      const r = await asSession(h, p.session)<{ token: string; info: { id: string } }>("POST", "/api/api-tokens", body);
      if (r.status !== 201) throw new Error(`Token anlegen: ${r.status} ${JSON.stringify(r.json)}`);
      return { token: r.json.token, id: r.json.info.id };
    },
    rpc,
    async call(token, name, args = {}) {
      const r = await rpc(token, "tools/call", { name, arguments: args });
      if (r.status !== 200) throw new Error(`tools/call ${name}: ${r.status} ${JSON.stringify(r.json)}`);
      const result = r.json.result;
      const text: string = result.content[0].text;
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: { message: text } }; // Prüffehler des SDK kommen als Text
      }
      return { isError: result.isError === true, text, body };
    },
    async enable() {
      await h.quine.settings.update({ "mcp.enabled": true });
    },
  };
  if (enabled) await m.enable();
  return m;
}

/** Inhalt der Datei `api-tokens.json` des Servers (leer, wenn es sie noch nicht gibt). */
export function tokenFile(dataDir: string): string {
  const file = join(dataDir, "api-tokens.json");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}
