import { execFile } from "node:child_process";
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
async function makeProbeRepo(probeDir: string): Promise<{ path: string; remove: () => void }> {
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
 * Legt eine kurzlebige Sandbox an, fragt `claude --version` ab und räumt wieder auf. Stimmt die Version nicht mit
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
    const result = await ws.exec(command, { timeoutMs: 60_000 });
    if (result.code !== 0) {
      throw new StartupError(`${command.join(" ")} im Sandbox-Image ist fehlgeschlagen (Code ${result.code}): ${result.stderr.trim().split("\n")[0] ?? ""}`.trim());
    }
    const found = parseVersion(result.stdout);
    if (found === undefined) throw new StartupError(`Die Ausgabe von ${command.join(" ")} enthält keine Versionsnummer: ${result.stdout.trim().slice(0, 100)}`);
    if (found !== expected) {
      throw new StartupError(
        `Das Sandbox-Image enthält claude ${found}, konfiguriert ist imageVersion ${expected}. Image neu bauen (Dockerfile des Sandbox-Plugins) oder imageVersion in worker-plugins.json anpassen.`,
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
