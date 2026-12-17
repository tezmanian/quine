import { afterEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@quine/plugin-sdk";
import { MAX_AUTOMATION_OUTPUT_CHARS, runAutomationCommand } from "../src/automation.js";
import { createStack, waitFor, type Stack } from "./stack.js";

/** Beispiel-Token nur zur Laufzeit zusammengesetzt (kein Secret im Quelltext) */
const ghToken = (): string => ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

type Spec = { lines?: string[]; stderr?: string; code?: number; hang?: boolean };
type Defn = { id: string };
type RunView = { runs: { status: string; reason?: string; exitCode: number | null; output: string; outputTruncated: boolean; trigger: string }[] };
type Reported = { result: { automation?: { output: string; exitCode: number | null; durationMs: number; hints: string[]; truncated: boolean } } };

async function runAutomation(spec: Spec, over: Record<string, unknown> = {}) {
  const seen: { timeoutMs: (number | undefined)[] } = { timeoutMs: [] };
  const s: Stack = await createStack({ server: { maxAttempts: 1 }, sandbox: { checks: (timeoutMs) => (seen.timeoutMs.push(timeoutMs), spec) } });
  const p = await s.project();
  expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "automations.enabled": true })).status).toBe(200);
  const created = await s.api<Defn>("POST", `/api/projects/${p.id}/automations`, { name: "Audit", type: "audit", trigger: { kind: "after-merge" }, command: "composer audit --format=json", format: "composer-audit", enabled: true, timeoutMinutes: 3, ...over });
  expect(created.status).toBe(201);
  expect((await s.api("POST", `/api/projects/${p.id}/automations/${created.json.id}/run`)).status).toBe(202);
  await s.start();
  const runs = async (): Promise<RunView["runs"]> => (await s.api<RunView>("GET", `/api/projects/${p.id}/automations/${created.json.id}/runs`)).json.runs;
  return { s, projectId: p.id, id: created.json.id, runs, seen };
}
const reported = (s: Stack): Reported[] => s.calls("/complete").map((r) => r.body as Reported);

describe("Automatisierung im Worker: Befehl in der Sandbox", () => {
  it("führt den Befehl ohne Umgebung und mit dem Zeitlimit aus dem Claim aus, meldet roh über die API; kein Agent, kein Push, nur /worker-Aufrufe", async () => {
    const { s, runs, seen } = await runAutomation({ lines: ['{"advisories":[]}'], code: 0 });
    const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf gespeichert");
    expect(run).toMatchObject({ status: "ok", exitCode: 0, trigger: "manual", output: '{"advisories":[]}' });
    // der Befehl des Projekts läuft in bash, ohne eigene Umgebung (keine Zugangsdaten), mit 3 Minuten Zeitlimit
    const bash = s.sandbox.spawnCalls?.filter((c) => c.cmd[0] === "bash") ?? [];
    expect(bash).toEqual([{ id: expect.any(String), cmd: ["bash", "-c", "composer audit --format=json"], env: undefined }]);
    expect(seen.timeoutMs).toEqual([3 * 60_000]);
    // roh gemeldet: Ausgabe, Exit-Code, Dauer, Hinweise; der Worker wertet nichts aus
    const body = reported(s).find((b) => b.result.automation !== undefined)?.result.automation;
    expect(body).toMatchObject({ output: '{"advisories":[]}', exitCode: 0, hints: [], truncated: false });
    expect(Object.keys(body ?? {}).sort()).toEqual(["durationMs", "exitCode", "hints", "output", "truncated"]);
    // kein Agent, kein Push, nichts außerhalb von /worker; die System-Aufgabe bleibt unsichtbar
    expect(s.agent.runs ?? []).toEqual([]);
    expect(s.gitCalls.filter((c) => c.args.includes("push"))).toEqual([]);
    expect(s.requests.every((r) => r.path.startsWith("/worker"))).toBe(true);
    expect((await s.api<unknown[]>("GET", "/api/tasks")).json).toEqual([]);
  });

  it("Exit-Code ≠ 0 mit Ausgabe ist ein normaler Lauf (Befunde)", async () => {
    const { runs } = await runAutomation({ lines: ['{"advisories":{"vendor/pkg":[{"advisoryId":"PKSA-test-0001","packageName":"vendor/pkg","affectedVersions":"<1.0","title":"Test","severity":"high"}]}}'], code: 1 });
    const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf");
    expect(run).toMatchObject({ status: "ok", exitCode: 1 });
  });

  it("Exit-Code ≠ 0 ohne jede Ausgabe ist ein Fehler, nie 'null Befunde'", async () => {
    const { runs } = await runAutomation({ code: 2 });
    const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf");
    expect(run).toMatchObject({ status: "error", exitCode: 2 });
    expect(run?.reason).toContain("ohne Ausgabe");
  });

  it("Zeitlimit der Sandbox (Exit-Code 124) → 'nicht ausgeführt' mit Grund", async () => {
    const { s, runs } = await runAutomation({ lines: ["halb fertig"], code: 124 });
    const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf");
    expect(run).toMatchObject({ status: "not-run", exitCode: null });
    expect(run?.reason).toContain("Zeitlimit");
    expect(reported(s).find((b) => b.result.automation)?.result.automation?.hints).toEqual(["timeout"]);
  });

  it("gesperrtes Netz oder nicht erreichbare Datenbank des Werkzeugs → 'nicht ausgeführt' mit Grund", async () => {
    const { s, runs } = await runAutomation({ lines: ["Failed to fetch"], stderr: "getaddrinfo ENOTFOUND registry.npmjs.org", code: 1 });
    const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf");
    expect(run).toMatchObject({ status: "not-run" });
    expect(run?.reason).toContain("Netz");
    expect(reported(s).find((b) => b.result.automation)?.result.automation?.hints).toEqual(["network"]);
  });

  it("Netzfehler ohne registry.-Host (Packagist, osv) → 'nicht ausgeführt' mit Hinweis network", async () => {
    for (const stderr of ["curl error 6 while downloading https://repo.packagist.org/packages.json: Could not resolve host: repo.packagist.org", 'Post "https://api.osv.dev/v1/query": dial tcp: lookup api.osv.dev: no such host']) {
      const { s, runs } = await runAutomation({ lines: [], stderr, code: 1 });
      const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf");
      expect(run).toMatchObject({ status: "not-run" });
      expect(reported(s).find((b) => b.result.automation)?.result.automation?.hints).toEqual(["network"]);
    }
  });

  it("gültiger JSON-Bericht mit Netzfehler-Wörtern im Advisory-Text ist ein normaler Lauf (kein Hinweis network)", async () => {
    const report = JSON.stringify({ advisories: { "vendor/pkg": [{ advisoryId: "PKSA-test-0002", packageName: "vendor/pkg", affectedVersions: "<1.0", title: "ECONNRESET handling: connection refused, failed to connect to host", severity: "high" }] } });
    const { s, runs } = await runAutomation({ lines: [report], code: 1 });
    const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf");
    expect(run).toMatchObject({ status: "ok", exitCode: 1 });
    expect(reported(s).find((b) => b.result.automation)?.result.automation?.hints).toEqual([]);
  });

  it("Netzfehler nur auf stdout ohne JSON → weiterhin Hinweis network", async () => {
    const { s, runs } = await runAutomation({ lines: ["Error: connect ECONNRESET 1.2.3.4:443"], stderr: "", code: 1 });
    const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf");
    expect(run).toMatchObject({ status: "not-run" });
    expect(reported(s).find((b) => b.result.automation)?.result.automation?.hints).toEqual(["network"]);
  });

  it("große Ausgabe wird am Worker gekürzt (Größenlimit) und im Server nochmals; ein Token verlässt den Worker nicht im Klartext", async () => {
    const chunk = "x".repeat(900);
    const lines = [`Fund ${ghToken()}`, ...Array.from({ length: 400 }, () => chunk)];
    const { s, runs } = await runAutomation({ lines, code: 1 });
    const [run] = await waitFor(async () => ((await runs()).length > 0 ? await runs() : undefined), 20000, "Lauf");
    const body = reported(s).find((b) => b.result.automation)?.result.automation;
    expect(body?.output.length).toBeLessThanOrEqual(MAX_AUTOMATION_OUTPUT_CHARS);
    expect(body?.truncated).toBe(true);
    expect(run?.outputTruncated).toBe(true);
    expect(run?.output.length).toBeLessThan(21_000);
    expect(JSON.stringify([run, body])).not.toContain(ghToken());
    // auch im Live-Log steht das Token nie
    expect(JSON.stringify(s.requests.map((r) => r.body))).not.toContain(ghToken());
  });
});

describe("runAutomationCommand (Einheit)", () => {
  afterEach(() => vi.useRealTimers());

  function fakeWs(spec: { lines: string[]; stderr?: string; code?: number; hang?: boolean }): { ws: Pick<Workspace, "spawn">; killed: () => number } {
    let killed = 0;
    const ws = {
      spawn: () => ({
        lines: (async function* () {
          for (const l of spec.lines) yield l;
          while (spec.hang && killed === 0) await new Promise((r) => setTimeout(r, 5));
        })(),
        stderr: () => spec.stderr ?? "",
        wait: async () => ({ code: killed > 0 ? 143 : (spec.code ?? 0) }),
        kill: async () => void (killed += 1),
      }),
    } as unknown as Pick<Workspace, "spawn">;
    return { ws, killed: () => killed };
  }

  it("hängender Befehl: nach Zeitlimit plus Karenz beendet, Hinweis timeout, kein Exit-Code", async () => {
    vi.useFakeTimers();
    const f = fakeWs({ lines: ["läuft"], hang: true });
    const p = runAutomationCommand(f.ws, "sleep 999", 1000);
    await vi.advanceTimersByTimeAsync(1000 + 10_000 + 50);
    const r = await p;
    expect(r).toMatchObject({ exitCode: null, hints: ["timeout"], aborted: false, output: "läuft" });
    expect(f.killed()).toBeGreaterThan(0);
  });

  it("Abbruch von außen: aborted, nichts zu melden", async () => {
    const ac = new AbortController();
    const f = fakeWs({ lines: ["x"], hang: true });
    const p = runAutomationCommand(f.ws, "sleep 999", 60_000, { signal: ac.signal });
    ac.abort();
    const r = await p;
    expect(r.aborted).toBe(true);
    expect(r.exitCode).toBeNull();
  });

  it("ohne stdout ist die Ausgabe das Ende von stderr; scrub läuft vor allem anderen", async () => {
    const f = fakeWs({ lines: [], stderr: `Fehler mit ${ghToken()}`, code: 3 });
    const r = await runAutomationCommand(f.ws, "x", 1000, { scrub: (t) => t.replaceAll(ghToken(), "[***]") });
    expect(r).toMatchObject({ output: "Fehler mit [***]", exitCode: 3, hints: [] });
  });

  it("bricht die Ausgabe am Limit ab und liest den Rest weiter (kein Hängen an einer vollen Pipe)", async () => {
    const f = fakeWs({ lines: Array.from({ length: 300 }, () => "y".repeat(1000)), code: 0 });
    const r = await runAutomationCommand(f.ws, "x", 1000);
    expect(r.truncated).toBe(true);
    expect(r.output.length).toBeLessThanOrEqual(MAX_AUTOMATION_OUTPUT_CHARS);
    expect(r.exitCode).toBe(0);
  });
});
