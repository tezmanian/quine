/** Umgebungsvariablen, mit denen Node (fetch) und Werkzeuge einen Proxy wählen. */
export const PROXY_VARS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
] as const;

/** Entfernt die Proxy-Variablen aus der Umgebung (Testaufbau; ändert nichts am Plugin). */
export function stripProxyEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of PROXY_VARS) delete env[name];
}
