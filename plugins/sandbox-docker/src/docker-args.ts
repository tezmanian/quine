import { LABEL_MANAGED, LABEL_SANDBOX, type ResourceNames } from "./names.js";
import { WORKSPACE_PATH, type MountInput } from "./validate.js";

/** Port des Egress-Proxys im Container (`image/egress-proxy.mjs`, Standard 3128). */
export const PROXY_PORT = 3128;
export const SANDBOX_HOME = "/home/agent";

export interface SandboxRunOptions {
  id: string;
  names: ResourceNames;
  image: string;
  /** Ordner des Klons auf dem Host */
  worktree: string;
  mounts: readonly MountInput[];
  /** `uid:gid` des Prozesses im Container */
  user: string;
  memory: string;
  cpus: string;
  pidsLimit: number;
  readOnlyRootfs: boolean;
  /** Ohne Proxy (leere Allowlist) hat die Sandbox gar kein Netz. */
  withProxy: boolean;
}

const labels = (id: string, role: string): string[] => [
  "--label",
  `${LABEL_MANAGED}=true`,
  "--label",
  `${LABEL_SANDBOX}=${id}`,
  "--label",
  `quine.role=${role}`,
];

/** Logrotation der Container (json-file, höchstens 3 × 10 MB), damit Docker-Logs nicht unbegrenzt wachsen. */
export const logArgs = ["--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3"];

const hardening = ["--init", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"];

function env(name: string, value: string): string[] {
  return ["-e", `${name}=${value}`];
}

/** Netz ohne Zugang nach außen: Die Sandbox hat dort kein Gateway. */
export function internalNetworkArgs(id: string, names: ResourceNames): string[] {
  return ["network", "create", "--internal", ...labels(id, "network"), names.internalNet];
}

/** Netz mit Zugang nach außen; nur der Proxy hängt daran. */
export function egressNetworkArgs(id: string, names: ResourceNames): string[] {
  return ["network", "create", ...labels(id, "network"), names.egressNet];
}

export interface ProxyRunOptions {
  id: string;
  names: ResourceNames;
  image: string;
  allow: readonly string[];
  ports: readonly number[];
}

/**
 * Der Proxy startet nur im internen Netz (dort ist er für die Sandbox erreichbar) und bekommt
 * danach per `network connect` den Zugang nach außen. Schreibgeschützt, ohne Rechte, mit Grenzen.
 */
export function proxyRunArgs(o: ProxyRunOptions): string[] {
  return [
    "run",
    "-d",
    "--name",
    o.names.proxy,
    ...labels(o.id, "egress-proxy"),
    "--network",
    o.names.internalNet,
    ...hardening,
    ...logArgs,
    "--read-only",
    "--user",
    "1000:1000",
    "--pids-limit",
    "256",
    "--memory",
    "256m",
    "--memory-swap",
    "256m",
    ...env("QUINE_ALLOW", o.allow.join(",")),
    ...env("QUINE_PORTS", o.ports.join(",")),
    ...env("QUINE_PROXY_PORT", String(PROXY_PORT)),
    o.image,
    "node",
    "/opt/quine/egress-proxy.mjs",
  ];
}

export function proxyConnectArgs(names: ResourceNames): string[] {
  return ["network", "connect", names.egressNet, names.proxy];
}

/** Prüft im Proxy-Container, ob er Verbindungen annimmt. */
export function proxyReadyArgs(names: ResourceNames): string[] {
  return [
    "exec",
    names.proxy,
    "node",
    "-e",
    `require('net').connect(${PROXY_PORT},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))`,
  ];
}

export function sandboxRunArgs(o: SandboxRunOptions): string[] {
  const [uid = "1000", gid = "1000"] = o.user.split(":");
  const proxy = `http://${o.names.proxy}:${PROXY_PORT}`;
  const proxyEnv = o.withProxy
    ? [
        ...env("HTTP_PROXY", proxy),
        ...env("HTTPS_PROXY", proxy),
        ...env("http_proxy", proxy),
        ...env("https_proxy", proxy),
        ...env("NO_PROXY", "localhost,127.0.0.1,::1"),
        ...env("no_proxy", "localhost,127.0.0.1,::1"),
      ]
    : [];
  return [
    "run",
    "-d",
    "--name",
    o.names.container,
    ...labels(o.id, "sandbox"),
    "--network",
    o.names.internalNet,
    ...hardening,
    ...logArgs,
    "--user",
    o.user,
    "--pids-limit",
    String(o.pidsLimit),
    "--memory",
    o.memory,
    "--memory-swap",
    o.memory,
    "--cpus",
    o.cpus,
    ...(o.readOnlyRootfs ? ["--read-only"] : []),
    // Docker hängt tmpfs sonst mit noexec ein. Werkzeuge (npx, esbuild, vitest-Worker, Test-Fakes) legen
    // dort Binärdateien/Skripte ab und starten sie. exec ist kein Rechtegewinn: nosuid, cap-drop ALL, no-new-privileges.
    "--tmpfs",
    "/tmp:rw,nosuid,exec,size=1g,mode=1777",
    "--tmpfs",
    `${SANDBOX_HOME}:rw,nosuid,exec,size=1g,mode=0700,uid=${uid},gid=${gid}`,
    ...env("HOME", SANDBOX_HOME),
    // Der Ordner gehört einem anderen Benutzer als dem im Container: Git soll ihn trotzdem benutzen.
    ...env("GIT_CONFIG_COUNT", "1"),
    ...env("GIT_CONFIG_KEY_0", "safe.directory"),
    ...env("GIT_CONFIG_VALUE_0", WORKSPACE_PATH),
    ...proxyEnv,
    "--mount",
    `type=bind,source=${o.worktree},target=${WORKSPACE_PATH}`,
    ...o.mounts.flatMap((m) => ["--mount", `type=bind,source=${m.host},target=${m.container}${m.readOnly ? ",readonly" : ""}`]),
    "-w",
    WORKSPACE_PATH,
    o.image,
    "sleep",
    "infinity",
  ];
}

/** `exec` mit Zeitlimit im Container: `timeout` beendet den Befehl selbst (ein Abbruch des Docker-Clients täte das nicht). */
export function execArgs(container: string, cmd: readonly string[], timeoutMs: number): string[] {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return ["exec", "-w", WORKSPACE_PATH, container, "timeout", "-k", "5", String(seconds), ...cmd];
}

export interface CleanupRunOptions {
  image: string;
  /** Ordner der Sandbox auf dem Host (`<workDir>/<id>`) */
  dir: string;
  user: string;
}

export const CLEANUP_PATH = "/cleanup";

/**
 * Leert den Ordner einer Sandbox **im Container** (Linux), ohne ihn selbst zu entfernen.
 * Nötig unter Windows: Links, die pnpm im Container anlegt (z. B. `node_modules/typescript`), lassen sich
 * vom Host aus nicht löschen (EPERM). Ohne Netz, ohne Rechte, nur dieser eine Ordner eingehängt.
 */
export function cleanupRunArgs(o: CleanupRunOptions): string[] {
  return [
    "run",
    "--rm",
    "--network",
    "none",
    ...hardening,
    "--user",
    o.user,
    "--mount",
    `type=bind,source=${o.dir},target=${CLEANUP_PATH}`,
    "--entrypoint",
    "find",
    o.image,
    CLEANUP_PATH,
    "-mindepth",
    "1",
    "-delete",
  ];
}
