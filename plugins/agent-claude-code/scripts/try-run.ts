/**
 * Echter Lauf (manuell, durch den Betreiber): Claude Code in der Docker-Sandbox mit echtem Token.
 *
 *   pnpm -r build
 *   export CLAUDE_CODE_OAUTH_TOKEN=…        # oder in <QUINE_DATA_DIR>/.env (Standard ./data/.env)
 *   pnpm --filter @quine/plugin-agent-claude-code try-run
 *
 * Optionen: --model <name>  --effort <low|medium|high>  --allow <host,host>  --timeout-min <n>
 *           --report <datei>  (schreibt den Bericht für VERIFIED.md dorthin)  --keep (Sandbox nicht entfernen)
 *
 * Die Aufgabe: „Lege README-test.md mit einem Satz an.“ in einem frischen Test-Repo. Das Skript gibt die
 * Ereignisse aus, prüft das Ergebnis im Klon und schreibt am Ende einen Bericht, den man in VERIFIED.md
 * übernimmt (Datum, Version, Dauer, Auffälligkeiten, ob `--verbose` nötig war, ob die Anmeldung des Hosts
 * weiter gilt). Das Token wird nie ausgegeben; Ausgaben laufen durch `scrub`.
 *
 * Exitcodes: 0 Lauf erfolgreich und README-test.md angelegt, 1 Lauf fehlgeschlagen, 2 Voraussetzung fehlt.
 * Braucht Node 22.18+ (führt .ts ohne Zusatzwerkzeug aus), Docker und Internet für api.anthropic.com.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { DockerSandboxProvider, resolveConfig } from "@quine/plugin-sandbox-docker";
import { ClaudeCodeAdapter, TOKEN_SECRET, scrub } from "@quine/plugin-agent-claude-code";
import type { AgentEvent, Workspace } from "@quine/plugin-sdk";

const run = promisify(execFile);
const PROMPT = "Lege README-test.md mit einem Satz an.";

function option(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

function fail(code: number, message: string): never {
  console.error(message);
  process.exit(code);
}

/** Token aus der Umgebung oder aus `<QUINE_DATA_DIR>/.env` (nur diese eine Variable wird gelesen). */
function readToken(): string | undefined {
  const fromEnv = process.env[TOKEN_SECRET];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const file = join(resolve(process.env["QUINE_DATA_DIR"] ?? "./data"), ".env");
  if (!existsSync(file)) return undefined;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = new RegExp(`^(?:export\\s+)?${TOKEN_SECRET}\\s*=\\s*(.*)$`).exec(line.trim());
    if (m?.[1] !== undefined) return m[1].trim().replace(/^(["'])(.*)\1$/, "$2") || undefined;
  }
  return undefined;
}

/** Größe und Änderungszeit der Anmeldedatei des Hosts, ohne sie zu lesen (gibt es nicht überall, z. B. nicht im macOS-Schlüsselbund). */
function credentialStamp(): string {
  const file = join(process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"), ".credentials.json");
  try {
    const s = statSync(file);
    return `${s.size} Byte, geändert ${s.mtime.toISOString()}`;
  } catch {
    return "nicht vorhanden (Anmeldung evtl. im Schlüsselbund des Systems)";
  }
}

async function hostCommand(args: string[]): Promise<string> {
  try {
    const { stdout } = await run("claude", args, { timeout: 15_000, windowsHide: true });
    return stdout.trim().split("\n")[0] ?? "";
  } catch (error) {
    return `nicht ausführbar (${(error as NodeJS.ErrnoException).code ?? "Fehler"})`;
  }
}

async function main(): Promise<void> {
  const token = readToken();
  if (token === undefined) {
    fail(
      2,
      [
        `Kein Token gefunden: ${TOKEN_SECRET} fehlt.`,
        "1. Einmal auf deinem Rechner:  claude setup-token   (Abo nötig; gibt ein langlebiges Token aus)",
        "2. Token als Umgebungsvariable setzen oder in ./data/.env (bzw. <QUINE_DATA_DIR>/.env) ablegen:",
        `     ${TOKEN_SECRET}=<Token>`,
        "3. Dieses Skript erneut starten.",
      ].join("\n"),
    );
  }
  const redact = (text: string): string => scrub(text, token);

  const workDir = mkdtempSync(join(tmpdir(), "quine-try-run-"));
  const provider = new DockerSandboxProvider(resolveConfig({ workDir: join(workDir, "sandboxes"), allowLocalRepos: true }), {
    log: { debug() {}, info: (m, d) => console.log(`  [sandbox] ${m}${d === undefined ? "" : ` ${JSON.stringify(d)}`}`), warn: (m) => console.warn(`  [sandbox] ${m}`), error: (m) => console.error(`  [sandbox] ${m}`) },
  });
  try {
    await provider.ping();
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    fail(2, `Docker ist nicht erreichbar: ${(error as Error).message}\nDocker Desktop starten (oder den Docker-Dienst) und erneut versuchen.`);
  }

  // Test-Repo
  const repo = join(workDir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    run("git", args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "Quine", GIT_AUTHOR_EMAIL: "quine@example.test", GIT_COMMITTER_NAME: "Quine", GIT_COMMITTER_EMAIL: "quine@example.test" } });
  await git("init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# Testprojekt\n");
  await git("add", ".");
  await git("commit", "--quiet", "-m", "init");

  const allow = ["api.anthropic.com", ...(option("allow")?.split(",").map((h) => h.trim()).filter(Boolean) ?? [])];
  const before = { stamp: credentialStamp(), version: await hostCommand(["--version"]), auth: await hostCommand(["auth", "status"]) };
  console.log(`Host: claude ${before.version}; Anmeldedatei: ${before.stamp}`);
  console.log(`Sandbox: Netz nur zu ${allow.join(", ")}`);

  const started = Date.now();
  let ws: (Workspace & { id: string }) | undefined;
  const events: { at: number; event: AgentEvent }[] = [];
  const notes: string[] = [];
  let sandboxVersion = "?";
  let verboseNeeded = "nicht geprüft";
  let exitCode = 1;
  let readme = "";
  let gitStatus = "";
  try {
    ws = await provider.create({ repoUrl: repo, branch: "quine/try-run", networkAllow: allow });
    sandboxVersion = (await ws.exec(["claude", "--version"], { timeoutMs: 60_000 })).stdout.trim();
    console.log(`Sandbox ${ws.id}: claude ${sandboxVersion}`);

    // Ist --verbose mit -p und stream-json nötig? (ohne Token: die CLI meldet es, bevor sie etwas ruft)
    const probe = ws.spawn(["claude", "-p", "--output-format", "stream-json"], { stdin: "x", timeoutMs: 60_000, env: { CLAUDE_CONFIG_DIR: "/tmp/probe-config" } });
    for await (const line of probe.lines) void line;
    await probe.wait();
    verboseNeeded = /requires --verbose/.test(probe.stderr()) ? "ja (ohne --verbose meldet die CLI einen Fehler)" : "nein (ohne --verbose kam keine Fehlermeldung)";

    const adapter = new ClaudeCodeAdapter({
      secrets: async (name) => (name === TOKEN_SECRET ? token : undefined),
      ...(option("timeout-min") === undefined ? {} : { timeoutMs: Number(option("timeout-min")) * 60_000 }),
    });
    const runId = randomUUID();
    const model = option("model");
    const effort = option("effort") as "low" | "medium" | "high" | undefined;
    console.log(`\nLauf ${runId} startet: „${PROMPT}“\n`);
    for await (const event of adapter.run({ runId, phase: "build", prompt: PROMPT, mcpServers: {}, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) }, ws)) {
      const at = Date.now() - started;
      events.push({ at, event });
      console.log(`+${(at / 1000).toFixed(1).padStart(5)} s  ${redact(describe(event))}`);
    }

    // Ergebnis im Klon prüfen
    const cat = await ws.exec(["cat", "README-test.md"]);
    readme = cat.code === 0 ? cat.stdout.trim() : "";
    gitStatus = (await ws.exec(["git", "status", "--short"])).stdout.trim();
    const done = events.map((e) => e.event).find((e) => e.type === "done");
    const ok = done?.type === "done" && done.ok && readme !== "";
    exitCode = ok ? 0 : 1;
    if (!readme) notes.push("README-test.md wurde nicht angelegt.");
    if (events.some((e) => e.event.type === "approval_request")) notes.push("Abgelehnte Werkzeugaufrufe (approval_request) kamen vor: siehe Ausgabe oben, ggf. --allowedTools erweitern.");
    if (events.some((e) => e.event.type === "usage" && e.event.limitHit)) notes.push("Limit-Meldung erkannt (usage.limitHit): Wortlaut und resetsAt oben festhalten und als Fixture ablegen.");
    if (events.filter((e) => e.event.type === "message" && /API-Fehler/.test(e.event.text)).length > 0) notes.push("API-Wiederholungen (api_retry) kamen vor: wahrscheinlich ein fehlender Host in der Allowlist oder ein Anmeldefehler.");
  } catch (error) {
    notes.push(`Fehler im Skript: ${redact((error as Error).message)}`);
  } finally {
    if (ws && !flag("keep")) await provider.destroy(ws.id).catch((e: unknown) => notes.push(`Sandbox konnte nicht entfernt werden: ${(e as Error).message}`));
    else if (ws) console.log(`\nSandbox ${ws.id} bleibt bestehen (--keep). Entfernen: docker rm -f quine-sbx-${ws.id}-proxy quine-sbx-${ws.id}`);
    rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }

  const after = { stamp: credentialStamp(), version: await hostCommand(["--version"]), auth: await hostCommand(["auth", "status"]) };
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const counts: Record<string, number> = {};
  for (const { event } of events) counts[event.type] = (counts[event.type] ?? 0) + 1;
  const done = events.map((e) => e.event).find((e): e is Extract<AgentEvent, { type: "done" }> => e.type === "done");
  const report = [
    `## Echter Lauf vom ${new Date().toISOString().slice(0, 10)}`,
    "",
    `- Version in der Sandbox: \`claude ${sandboxVersion}\` (Image-Stand laut Dockerfile: 2.1.330)`,
    `- Ergebnis: ${exitCode === 0 ? "erfolgreich" : "FEHLGESCHLAGEN"}${done ? `; done ok=${done.ok}: ${redact(done.summary).slice(0, 300)}` : "; kein done-Ereignis"}`,
    `- Dauer: ${seconds} s; erstes Ereignis nach ${events[0] ? (events[0].at / 1000).toFixed(1) : "?"} s`,
    `- Ereignisse: ${Object.entries(counts).map(([k, v]) => `${k} ×${v}`).join(", ") || "keine"}`,
    `- \`--verbose\` nötig: ${verboseNeeded}`,
    `- README-test.md im Klon: ${readme ? `ja („${redact(readme).slice(0, 200)}“)` : "nein"}; \`git status --short\`: ${gitStatus || "(leer)"}`,
    `- Anmeldung auf dem Host: \`claude --version\` vorher/nachher ${before.version} / ${after.version}; \`claude auth status\` Exitcode-Zeile vorher/nachher: ${before.auth} / ${after.auth}; Anmeldedatei vorher: ${before.stamp}; nachher: ${after.stamp}. ${before.stamp === after.stamp ? "Unverändert." : "VERÄNDERT: genau prüfen!"} **Zusätzlich von Hand prüfen:** \`claude\` auf dem Rechner starten und eine Frage stellen (die Anmeldung muss weiter gelten).`,
    `- Auffälligkeiten: ${notes.length === 0 ? "keine" : notes.join(" ")}`,
    "",
  ].join("\n");
  console.log(`\n${"=".repeat(70)}\n${report}${"=".repeat(70)}`);
  const reportFile = option("report");
  if (reportFile !== undefined) {
    writeFileSync(reportFile, report, "utf8");
    console.log(`Bericht geschrieben: ${reportFile}`);
  }
  process.exit(exitCode);
}

function describe(event: AgentEvent): string {
  switch (event.type) {
    case "message":
      return `message         ${event.text.replace(/\s+/g, " ").slice(0, 160)}`;
    case "tool_call":
      return `tool_call       ${event.name} ${JSON.stringify(event.input).slice(0, 140)}`;
    case "file_change":
      return `file_change     ${event.path}`;
    case "approval_request":
      return `approval_request ${event.action} (Risiko ${event.risk})`;
    case "usage":
      return `usage           ${event.limitHit ? `LIMIT erreicht${event.resetsAt ? `, zurück ab ${event.resetsAt}` : ""}` : `${event.tokens ?? "?"} Tokens`}`;
    case "done":
      return `done            ok=${event.ok}  ${event.summary.slice(0, 200)}`;
  }
}

await main();
