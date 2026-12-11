import { execFileSync } from "node:child_process";

/** Gültiger Build-Commit: 7 bis 40 Hexzeichen */
const SHA_PATTERN = /^[0-9a-f]{7,40}$/;

const runGit = (args: readonly string[], cwd?: string): string => execFileSync("git", [...args], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });

/**
 * Build-Commit des Workers für die Meldung an den Server („Hinweis auf neue Version“): `QUINE_BUILD_SHA` (beim Image-Build gesetzt;
 * ungültige Werte werden verworfen), sonst `git rev-parse HEAD` im Arbeitsverzeichnis, sonst `undefined`. Wird einmal beim Start berechnet.
 */
export function buildSha(env: Readonly<Record<string, string | undefined>>, execGit: (args: readonly string[], cwd?: string) => string = runGit, cwd?: string): string | undefined {
  const valid = (value: string | undefined): string | undefined => {
    const sha = value?.trim().toLowerCase();
    return sha !== undefined && SHA_PATTERN.test(sha) ? sha : undefined;
  };
  const fromEnv = valid(env["QUINE_BUILD_SHA"]);
  if (fromEnv !== undefined) return fromEnv;
  try {
    return valid(execGit(["rev-parse", "HEAD"], cwd));
  } catch {
    return undefined;
  }
}
