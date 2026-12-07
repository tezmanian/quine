import { type AuthState } from "./auth";

/**
 * Ist ein auth-Plugin aktiv? Der Server sagt es: `GET /api/auth/providers` ist nur dann nicht leer (Entscheidung 0017).
 * Das Ergebnis wird kurz gemerkt (30 s), damit nicht jede Anfrage den Server fragt. Nicht erreichbar → `unknown`
 * (wird nicht gemerkt; die UI bleibt dann geschlossen). Kein `server-only`: Proxy und Server-Komponenten nutzen es.
 */
export const AUTH_STATE_TTL_MS = 30_000;

let cache: { state: Exclude<AuthState, "unknown">; at: number } | undefined;
let warned = false;

export interface AuthStateDeps {
  fetch?: typeof fetch;
  now?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  warn?: (message: string) => void;
}

export const resetAuthStateCache = (): void => {
  cache = undefined;
  warned = false;
};

export async function getAuthState(deps: AuthStateDeps = {}): Promise<AuthState> {
  const env = deps.env ?? process.env;
  const now = (deps.now ?? Date.now)();
  if (cache && now - cache.at < AUTH_STATE_TTL_MS) return cache.state;
  const base = (env["QUINE_SERVER_URL"] ?? "http://127.0.0.1:3001").replace(/\/+$/, "");
  const token = env["QUINE_UI_TOKEN"];
  let state: Exclude<AuthState, "unknown">;
  try {
    const res = await (deps.fetch ?? fetch)(`${base}/api/auth/providers`, {
      cache: "no-store",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return "unknown";
    const list: unknown = await res.json();
    if (!Array.isArray(list)) return "unknown";
    state = list.length > 0 ? "active" : "inactive";
  } catch {
    return "unknown";
  }
  cache = { state, at: now };
  if (state === "active" && !warned && (env["QUINE_WEB_PASSWORD"] ?? "").trim() !== "") {
    warned = true;
    (deps.warn ?? console.warn)("QUINE_WEB_PASSWORD ist abgeschaltet: Der Server meldet ein auth-Plugin, es gilt die Anmeldung über Sitzungen.");
  }
  return state;
}
