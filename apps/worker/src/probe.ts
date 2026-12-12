import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Logger, SandboxProvider } from "@quine/plugin-sdk";

const run = promisify(execFile);

export class StartupError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StartupError";
  }
}

/** Der Befehl, der die Version der Agent-CLI im Sandbox-Image nennt (Entscheidung 0009, Punkt 5). */
export const VERSION_COMMAND = ["claude", "--version"] as const;

/** Das erste `x.y.z` in der Ausgabe von `claude --version` („2.1.330 (Claude Code)“). */
export function parseVersion(output: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(output)?.[1];
}

/**
 * Ein winziges Git-Repo, das die Sandbox klonen kann: Ohne Repo lässt sich keine Sandbox anlegen.
 * Liegt unter `probeDir` (das das Sandbox-Plugin dafür als `localRepoRoots` freigibt) und wird danach gelöscht.
 */
export async function makeProbeRepo(probeDir: string): Promise<{ path: string; remove: () => void }> {
  mkdirSync(probeDir, { recursive: true });
  const path = mkdtempSync(join(probeDir, "repo-"));
  const git = (...args: string[]) => run("git", ["-c", "user.name=Quine", "-c", "user.email=quine@localhost", ...args], { cwd: path, windowsHide: true });
  await git("init", "--quiet", "-b", "main");
  writeFileSync(join(path, "README.md"), "# Quine: Prüfung des Sandbox-Images\n");
  await git("add", ".");
  await git("commit", "--quiet", "-m", "probe");
  return { path, remove: () => rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) };
}

/**
 * Prüft, ob der Klon der Sandbox im Container ankommt: Eine Datei mit Zufallsnamen und -inhalt wird auf dem Host unter
 * `hostPath` angelegt und im Container mit `test -f` gesucht. Das scheitert, wenn das Arbeitsverzeichnis des Workers
 * (läuft er selbst im Container) nicht unter demselben Pfad wie auf dem Host liegt: Docker hängt dann einen leeren Ordner ein.
 * Die Datei wird immer wieder entfernt. Ohne `hostPath` gibt es nichts zu prüfen.
 */
export async function checkWorkDirVisible(ws: { path: string; hostPath?: string; exec: (cmd: string[], opts?: { timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }> }): Promise<void> {
  const hostPath = ws.hostPath;
  if (hostPath === undefined) return;
  const name = `.quine-workdir-check-${randomBytes(8).toString("hex")}`;
  const file = join(hostPath, name);
  const hint = `Das Arbeitsverzeichnis ${hostPath} muss im Worker-Container unter demselben Pfad liegen wie auf dem Host (in deploy/docker-compose.yml der Mount „<Pfad>:<Pfad>“ und QUINE_WORK_DIR mit gleichem Wert); der Docker-Socket muss eingehängt sein.`;
  try {
    try {
      writeFileSync(file, randomBytes(16).toString("hex"));
    } catch (cause) {
      throw new StartupError(`Das Arbeitsverzeichnis ${hostPath} ist nicht beschreibbar (${cause instanceof Error ? cause.message : String(cause)}). Der Benutzer des Workers (UID 1000) braucht Schreibrechte. ${hint}`, { cause });
    }
    let result: { code: number };
    try {
      result = await ws.exec(["test", "-f", `${ws.path}/${name}`], { timeoutMs: 30_000 });
    } catch (cause) {
      throw new StartupError(`Die Prüfung des Arbeitsverzeichnisses ${hostPath} im Container ist fehlgeschlagen (${cause instanceof Error ? cause.message : String(cause)}). ${hint}`, { cause });
    }
    if (result.code !== 0) {
      throw new StartupError(`Die Prüfung des Arbeitsverzeichnisses ist fehlgeschlagen: Die Datei, die der Worker in ${hostPath} angelegt hat, ist im Sandbox-Container nicht sichtbar. ${hint}`);
    }
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * Legt eine kurzlebige Sandbox an, prüft das Arbeitsverzeichnis (`checkWorkDirVisible`), fragt `claude --version` ab und räumt wieder auf. Stimmt die Version nicht mit
 * `expected` (Konfiguration `imageVersion` des Agent-Plugins) überein, oder gibt es `claude` im Image nicht, ist das ein
 * `StartupError`: Der Worker würde sonst Läufe mit einer anderen CLI starten, als die geprüfte Version.
 */
export async function checkImageVersion(options: {
  sandbox: SandboxProvider;
  expected: string;
  probeDir: string;
  log: Logger;
  command?: readonly string[];
}): Promise<string> {
  const { sandbox, expected, log } = options;
  const command = [...(options.command ?? VERSION_COMMAND)];
  const repo = await makeProbeRepo(options.probeDir);
  let sandboxId: string | undefined;
  try {
    const ws = await sandbox.create({ repoUrl: repo.path, branch: "quine/probe", networkAllow: [] });
    sandboxId = ws.id;
    await checkWorkDirVisible(ws);
    const result = await ws.exec(command, { timeoutMs: 60_000 });
    if (result.code !== 0) {
      throw new StartupError(`${command.join(" ")} im Sandbox-Image ist fehlgeschlagen (Code ${result.code}): ${result.stderr.trim().split("\n")[0] ?? ""}`.trim());
    }
    const found = parseVersion(result.stdout);
    if (found === undefined) throw new StartupError(`Die Ausgabe von ${command.join(" ")} enthält keine Versionsnummer: ${result.stdout.trim().slice(0, 100)}`);
    if (found !== expected) {
      throw new StartupError(
        `Das Sandbox-Image enthält ${command[0] ?? "die CLI"} ${found}, konfiguriert ist imageVersion ${expected}. Image neu bauen (Dockerfile des Sandbox-Plugins) oder imageVersion in worker-plugins.json anpassen.`,
      );
    }
    log.info("Sandbox-Image geprüft", { version: found });
    return found;
  } catch (error) {
    if (error instanceof StartupError) throw error;
    throw new StartupError(`Die kurzlebige Sandbox für die Prüfung der Image-Version ließ sich nicht anlegen: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    if (sandboxId !== undefined) await sandbox.destroy(sandboxId).catch((e: unknown) => log.warn("Prüf-Sandbox konnte nicht entfernt werden", { message: e instanceof Error ? e.message : String(e) }));
    repo.remove();
  }
}
