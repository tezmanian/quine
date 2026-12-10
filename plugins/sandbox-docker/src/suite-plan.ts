import { fileURLToPath } from "node:url";
import {
  cleanupRunArgs,
  egressNetworkArgs,
  execArgs,
  internalNetworkArgs,
  proxyConnectArgs,
  proxyReadyArgs,
  proxyRunArgs,
  sandboxRunArgs,
} from "./docker-args.js";
import { resourceNames, uuidv7, type ResourceNames } from "./names.js";
import { DEFAULT_CONFIG, DEFAULT_IMAGE, clampCpus } from "./provider.js";
import { normalizeAllowList } from "./validate.js";

/**
 * Plan für `scripts/sandbox-suite.sh`: die Docker-Aufrufe, mit denen `DockerSandboxProvider.create` eine Sandbox anlegt
 * (gleiche Reihenfolge, gleiche Bausteine aus `docker-args.ts`), plus die Schritte der Test-Suite.
 * Das Skript führt sie nur aus; es enthält keine eigene Kopie der Optionen.
 */
export interface SuitePlanInput {
  id?: string;
  /** Ordner der Arbeitskopie auf dem Host (wird als /workspace eingehängt) */
  worktree: string;
  image?: string;
  /** Hosts, die der Egress-Proxy durchlässt (Standard: Registry für `pnpm install`) */
  allow?: readonly string[];
  /** `uid:gid` im Container (Standard: wie der Provider unter Linux) */
  user?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  /** Anzahl CPUs des Docker-Hosts (`docker info`), begrenzt `cpus` wie der Provider */
  hostCpus?: number;
  /** Zeitlimit je Suite-Schritt */
  stepTimeoutMs?: number;
}

export interface SuiteStep {
  name: string;
  cmd: string[];
}

export interface SuitePlan {
  id: string;
  names: ResourceNames;
  image: string;
  /** Docker-Aufrufe (ohne `docker` davor), in der Reihenfolge des Providers */
  setup: { name: string; args: string[] }[];
  /** `docker exec`-Aufrufe der Suite */
  steps: { name: string; args: string[] }[];
  /** Aufräumen: Ordner im Container leeren, dann Container, Proxy, Netze */
  teardown: { name: string; args: string[] }[];
  cleanupFolder: string[];
}

export const DEFAULT_SUITE_ALLOW = ["registry.npmjs.org"];
export const DEFAULT_STEP_TIMEOUT_MS = 60 * 60_000;

/** Jeder Schritt einzeln, damit ein roter Schritt die folgenden nicht verdeckt. */
export const SUITE_STEPS: readonly SuiteStep[] = [
  { name: "install", cmd: ["pnpm", "install", "--frozen-lockfile"] },
  { name: "typecheck", cmd: ["pnpm", "typecheck"] },
  { name: "build", cmd: ["pnpm", "-r", "build"] },
  // --no-bail: alle Pakete laufen, auch wenn eines rot ist (`pnpm test` bricht beim ersten roten Paket ab)
  { name: "test", cmd: ["pnpm", "-r", "--no-bail", "--if-present", "test"] },
];

export function defaultUser(): string {
  if (process.platform === "linux" && typeof process.getuid === "function" && typeof process.getgid === "function") {
    return `${process.getuid()}:${process.getgid()}`;
  }
  return "1000:1000";
}

export function buildSuitePlan(input: SuitePlanInput): SuitePlan {
  const id = input.id ?? uuidv7();
  const names = resourceNames(id);
  const image = input.image ?? DEFAULT_IMAGE;
  const allow = normalizeAllowList(input.allow ?? DEFAULT_SUITE_ALLOW);
  const user = input.user ?? defaultUser();
  const timeoutMs = input.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const withProxy = allow.length > 0;

  const setup: SuitePlan["setup"] = [{ name: "Netz anlegen", args: internalNetworkArgs(id, names) }];
  if (withProxy) {
    setup.push(
      { name: "Egress-Netz anlegen", args: egressNetworkArgs(id, names) },
      { name: "Egress-Proxy starten", args: proxyRunArgs({ id, names, image, allow, ports: DEFAULT_CONFIG.allowedPorts }) },
      { name: "Egress-Proxy ans Netz nach außen hängen", args: proxyConnectArgs(names) },
      { name: "Egress-Proxy bereit?", args: proxyReadyArgs(names) },
    );
  }
  setup.push({
    name: "Container starten",
    args: sandboxRunArgs({
      id,
      names,
      image,
      worktree: input.worktree,
      mounts: [],
      user,
      memory: input.memory ?? DEFAULT_CONFIG.memory,
      cpus: clampCpus(input.cpus ?? DEFAULT_CONFIG.cpus, input.hostCpus),
      pidsLimit: input.pidsLimit ?? DEFAULT_CONFIG.pidsLimit,
      readOnlyRootfs: DEFAULT_CONFIG.readOnlyRootfs,
      withProxy,
    }),
  });

  const cleanupFolder = cleanupRunArgs({ image, dir: input.worktree, user });
  return {
    id,
    names,
    image,
    setup,
    steps: SUITE_STEPS.map((s) => ({ name: s.name, args: execArgs(names.container, s.cmd, timeoutMs) })),
    cleanupFolder,
    teardown: [
      { name: "Container entfernen", args: ["rm", "-f", names.container] },
      { name: "Proxy entfernen", args: ["rm", "-f", names.proxy] },
      { name: "Egress-Netz entfernen", args: ["network", "rm", names.egressNet] },
      { name: "Netz entfernen", args: ["network", "rm", names.internalNet] },
    ],
  };
}

/** Befehl im Container der Sandbox (für die Diagnose des Skripts), mit Zeitlimit wie `exec`. */
export function execInSandbox(plan: SuitePlan, cmd: readonly string[], timeoutMs = 120_000): string[] {
  return execArgs(plan.names.container, cmd, timeoutMs);
}

/**
 * CLI: `node dist/suite-plan.js <worktree> [id]` gibt den Plan als JSON aus.
 * `node dist/suite-plan.js <worktree> <id> <abschnitt>[:<nr>]` gibt die Argumente eines Aufrufs NUL-getrennt aus
 * (setup:0, steps:2, teardown:1, cleanupFolder), `names` die Ressourcennamen, `exec -- <cmd…>` einen Exec-Aufruf.
 * Umgebung: QUINE_SUITE_IMAGE, _ALLOW (Komma), _MEMORY, _CPUS, _PIDS, _HOST_CPUS, _STEP_TIMEOUT_MS.
 */
function main(argv: string[]): void {
  const [worktree, id, what, ...rest] = argv;
  if (!worktree) {
    process.stderr.write("Aufruf: node dist/suite-plan.js <worktree> [id] [abschnitt[:nr]]\n");
    process.exit(2);
  }
  const e = process.env;
  const num = (v: string | undefined): number | undefined => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const plan = buildSuitePlan({
    worktree,
    ...(id ? { id } : {}),
    ...(e["QUINE_SUITE_IMAGE"] ? { image: e["QUINE_SUITE_IMAGE"] } : {}),
    ...(e["QUINE_SUITE_ALLOW"] !== undefined ? { allow: e["QUINE_SUITE_ALLOW"].split(",").filter((h) => h !== "") } : {}),
    ...(e["QUINE_SUITE_MEMORY"] ? { memory: e["QUINE_SUITE_MEMORY"] } : {}),
    ...(e["QUINE_SUITE_CPUS"] ? { cpus: e["QUINE_SUITE_CPUS"] } : {}),
    ...(num(e["QUINE_SUITE_PIDS"]) !== undefined ? { pidsLimit: num(e["QUINE_SUITE_PIDS"]) as number } : {}),
    ...(num(e["QUINE_SUITE_HOST_CPUS"]) !== undefined ? { hostCpus: num(e["QUINE_SUITE_HOST_CPUS"]) as number } : {}),
    ...(num(e["QUINE_SUITE_STEP_TIMEOUT_MS"]) !== undefined ? { stepTimeoutMs: num(e["QUINE_SUITE_STEP_TIMEOUT_MS"]) as number } : {}),
  });
  if (!what) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }
  const nul = (args: readonly string[]): void => void process.stdout.write(args.map((a) => `${a}\0`).join(""));
  if (what === "names") return nul([plan.id, plan.names.container, plan.names.proxy, plan.names.internalNet, plan.names.egressNet]);
  if (what === "exec") return nul(execInSandbox(plan, rest));
  if (what === "cleanupFolder") return nul(plan.cleanupFolder);
  const [section, index] = what.split(":");
  const list = section === "setup" ? plan.setup : section === "steps" ? plan.steps : section === "teardown" ? plan.teardown : undefined;
  if (!list) {
    process.stderr.write(`Unbekannter Abschnitt: ${what}\n`);
    process.exit(2);
  }
  if (index === undefined) return void process.stdout.write(`${list.length}\n`);
  const entry = list[Number(index)];
  if (!entry) {
    process.stderr.write(`Kein Eintrag ${what}\n`);
    process.exit(2);
  }
  process.stdout.write(`${entry.name}\0`);
  nul(entry.args);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
