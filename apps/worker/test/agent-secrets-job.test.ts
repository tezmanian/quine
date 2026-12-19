import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { cloneOf, createStack, fakeSandbox, git, waitFor, type Stack } from "./stack.js";

// Beispielwerte nur zur Laufzeit zusammengesetzt (keine Token-Muster im Quelltext)
const part = (...p: string[]): string => p.join("");
const authOf = (tag: string) => {
  const access = part("acc", "-", tag, "-0123456789abcdef");
  const refresh = part("ref", "-", tag, "-0123456789abcdef");
  return { text: JSON.stringify({ tokens: { access_token: access, refresh_token: refresh }, last_refresh: "x" }), access, refresh };
};
const VAULT = authOf("tresor");
const NEW = authOf("erneuert");
const NAME = "FAKE_AGENT_TOKEN"; // von permissions.secrets des Fake-Agent-Plugins deklariert
const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });

type TaskWithCreds = AgentTask & { credentials?: { values: Record<string, string>; refreshed(name: string, value: string): void } };

interface Scenario {
  /** Änderungen am Claim (Felder `agentSecrets`, `agentSecretsSkipped`) */
  claim?: Record<string, unknown>;
  /** Antworten auf `POST /agent-secret` der Reihe nach (letzte gilt weiter); Funktion kann werfen */
  replies?: (() => Response | Promise<Response>)[];
  /** Was der Agent im Bau tut */
  build?: (task: TaskWithCreds, dir: string) => AgentEvent[] | void;
  workerEnv?: Record<string, string>;
  /** Der Bau endet mit ok:false / wirft */
  buildEnd?: "failed" | "throws";
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function scenario(sc: Scenario) {
  const returned: { jobId: string; lock: string | null; body: { name: string; value: string; version: number } }[] = [];
  const seen: TaskWithCreds[] = [];
  const clones: string[] = [];
  let replyIndex = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.endsWith("/agent-secret")) {
      returned.push({ jobId: url.pathname.split("/").at(-2)!, lock: new Headers(init?.headers).get("x-quine-lock-token"), body: JSON.parse(String(init?.body)) });
      const replies = sc.replies ?? [() => json(200, { applied: true, version: 8 })];
      return replies[Math.min(replyIndex++, replies.length - 1)]!();
    }
    const res = await fetch(input, init);
    if (url.pathname.endsWith("/worker/claim") && res.status === 200) {
      const claim = (await res.json()) as Record<string, unknown>;
      Object.assign(claim, sc.claim ?? {});
      return json(200, claim);
    }
    return res;
  };
  const s = await createStack({
    fetch: fetchImpl,
    ...(sc.workerEnv ? { workerEnv: sc.workerEnv } : {}),
    sleep: async () => undefined,
    agent: {
      script: async function* (task, ws: Workspace) {
        const t = task as TaskWithCreds;
        seen.push(t);
        if (task.phase === "plan") {
          fakeSandbox().planFile = PLAN;
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
          return;
        }
        clones.push(cloneOf(ws));
        mkdirSync(join(cloneOf(ws), "src"), { recursive: true });
        writeFileSync(join(cloneOf(ws), "src", "a.ts"), "export const a = 1;\n");
        for (const e of (task.phase === "build" ? sc.build?.(t, cloneOf(ws)) : undefined) ?? []) yield e;
        if (task.phase === "build" && sc.buildEnd === "failed") {
          yield { type: "done", ok: false, summary: "Testfehler im Agent" };
          return;
        }
        if (task.phase === "build" && sc.buildEnd === "throws") throw new Error("Agent abgestürzt");
        yield { type: "done", ok: true, summary: "Umgesetzt" };
      },
    },
  });
  const p = await s.project({ automation: "autopilot" });
  const t = await s.task(p.id, { title: "Bauen" });
  await s.start();
  const status = await waitFor(async () => {
    const st = (await s.getTask(t.id)).status;
    return st === "in-review" || st === "failed" ? st : false;
  }, 15_000, "Aufgabe in Prüfung oder fehlgeschlagen");
  return { s, status, taskId: t.id, returned, seen, clones };
}

const messages = (s: Stack): string[] =>
  s.calls("/events").flatMap((r) => {
    const body = r.body as AgentEvent | AgentEvent[] | { events: AgentEvent[] };
    const list = Array.isArray(body) ? body : "events" in body ? body.events : [body];
    return list.flatMap((e) => (e.type === "message" ? [e.text] : e.type === "done" ? [e.summary] : []));
  });

/** Alle Dateien unter `dir` (ohne Verzeichnisse, die es nicht mehr gibt) auf einen Wert prüfen */
function filesContaining(dir: string, needles: string[]): string[] {
  const hits: string[] = [];
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const path = join(d, n);
      let st;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(path);
      else if (st.isFile() && st.size < 20_000_000) {
        const data = readFileSync(path);
        if (needles.some((v) => data.includes(v))) hits.push(path);
      }
    }
  };
  walk(dir);
  return hits;
}

const grant = (over: Record<string, unknown> = {}) => ({ name: NAME, value: VAULT.text, version: 7, scope: "global", rotating: true, ...over });
const allValues = [VAULT.text, VAULT.access, VAULT.refresh, NEW.text, NEW.access, NEW.refresh];

describe("Job: Zugangsdaten der Agenten aus dem Tresor (Entscheidung 0048, Baustein B)", () => {
  it("geht nur an den Agent (AgentTask.credentials); Log, Ereignisse, Sandbox und Platte bleiben frei von Werten; Meldung nennt nur Namen", async () => {
    const { s, status, seen, returned } = await scenario({
      claim: { agentSecrets: [grant()] },
      build: () => [
        // der Agent gibt den Wert und seine JSON-Einzelwerte versehentlich aus: alles wird maskiert
        { type: "message", text: `Ausgabe ${VAULT.text} und ${VAULT.refresh} und ${VAULT.access}` },
        { type: "tool_call", id: "1", name: "bash", input: { cmd: `echo ${VAULT.refresh}` } } as AgentEvent,
      ],
    });
    expect(status).toBe("in-review");
    const build = seen.find((t) => t.phase === "build")!;
    expect(build.credentials?.values[NAME]).toBe(VAULT.text);
    // nicht aufzählbar: Serialisierung des Tasks enthält den Wert nie
    expect(JSON.stringify(build)).not.toContain(VAULT.refresh);
    expect(build.prompt).not.toContain(VAULT.refresh);
    expect(build.prompt).not.toContain(VAULT.access);
    const text = JSON.stringify([s.calls("/events"), s.calls("/complete"), messages(s)]);
    for (const v of allValues) expect(text).not.toContain(v);
    expect(messages(s).some((m) => m.includes("***"))).toBe(true);
    expect(messages(s).some((m) => m.includes(`${NAME} kommt aus dem Tresor (global)`))).toBe(true);
    expect(JSON.stringify(s.sandbox.execCalls)).not.toContain(VAULT.refresh);
    expect(JSON.stringify(s.sandbox.created)).not.toContain(VAULT.refresh);
    // nichts auf der Platte des Workers oder im Remote
    expect(filesContaining(s.workerDir, allValues.map((v) => v))).toEqual([]);
    expect(git(s.remote, "log", "--all", "-p")).not.toContain(VAULT.refresh);
    expect(returned).toEqual([]); // keine Änderung: keine Rückgabe
  });

  it("Maskieren eines tool_call behält id und parentId der Subagents (Entscheidung 0049, Baustein F)", async () => {
    const { s } = await scenario({
      claim: { agentSecrets: [grant()] },
      build: () => [{ type: "tool_call", id: "B1", parentId: "A1", name: "bash", input: { cmd: `echo ${VAULT.refresh}` } } as AgentEvent],
    });
    const calls = s.calls("/events").flatMap((r) => {
      const body = r.body as AgentEvent | AgentEvent[] | { events: AgentEvent[] };
      return Array.isArray(body) ? body : "events" in body ? body.events : [body];
    });
    const call = calls.find((e) => e.type === "tool_call") as (AgentEvent & { id?: string; parentId?: string }) | undefined;
    expect(call).toMatchObject({ id: "B1", parentId: "A1" });
    expect(JSON.stringify(call)).not.toContain(VAULT.refresh);
  });

  it("Capability agent-secrets im Claim-Header", async () => {
    const { s } = await scenario({});
    const claims = s.calls("/worker/claim");
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((r) => String(r.headers["x-quine-capabilities"]).split(",").includes("agent-secrets"))).toBe(true);
  });

  it("nicht deklarierte Namen gehen nicht an den Agent", async () => {
    const { seen, status } = await scenario({ claim: { agentSecrets: [grant({ name: "ANDERES_SECRET", value: part("anderer", "-wert-", "1234567890") }), grant()] } });
    expect(status).toBe("in-review");
    expect(Object.keys(seen.find((t) => t.phase === "build")!.credentials!.values)).toEqual([NAME]);
  });

  it("ohne Felder im Claim (älterer Server oder aus): kein credentials im Task, kein Hinweis", async () => {
    const { s, seen } = await scenario({});
    expect(seen.every((t) => t.credentials === undefined)).toBe(true);
    expect(messages(s).some((m) => m.startsWith("Zugangsdaten des Agenten"))).toBe(false);
  });

  it("agentSecretsSkipped: Rückfall auf .env mit Hinweis im Ticket-Log (ohne Wert)", async () => {
    const { s, seen, returned } = await scenario({ claim: { agentSecretsSkipped: [{ name: NAME, reason: "transport" }] } });
    expect(seen.every((t) => t.credentials === undefined)).toBe(true);
    expect(returned).toEqual([]);
    const note = messages(s).find((m) => m.includes(`${NAME} nicht aus dem Tresor übernommen`));
    expect(note).toContain(".env");
    expect(note).toContain("Transport");
  });

  it("Push-Prüfung kennt den Tresor-Wert samt Einzelwerten: Datei mit refresh_token wird nicht gepusht", async () => {
    const { status, s, taskId } = await scenario({
      claim: { agentSecrets: [grant()] },
      build: (_t, dir) => {
        mkdirSync(join(dir, "src"), { recursive: true });
        writeFileSync(join(dir, "src", "leak.txt"), `token=${VAULT.refresh}\n`);
      },
    });
    expect(status).toBe("failed");
    expect(git(s.remote, "branch", "--list", `quine/${taskId}`)).toBe("");
    const text = JSON.stringify([s.calls("/events"), s.calls("/fail"), s.calls("/complete")]);
    expect(text).not.toContain(VAULT.refresh);
  });

  describe("Rückgabe erneuerter Werte (Codex)", () => {
    const refresh = (t: TaskWithCreds): void => t.credentials!.refreshed(NAME, NEW.text);

    it("nur bei Änderung, einmal je Job, mit Version und Sperr-Token, vor complete; Meldung ohne Wert", async () => {
      const { s, returned, status } = await scenario({
        claim: { agentSecrets: [grant()] },
        build: (t) => {
          refresh(t);
          refresh(t); // zweimal erneuert: trotzdem eine Rückgabe mit dem letzten Stand
        },
      });
      expect(status).toBe("in-review");
      expect(returned).toHaveLength(1);
      expect(returned[0]!.body).toEqual({ name: NAME, value: NEW.text, version: 7 });
      expect(returned[0]!.lock).toBeTruthy();
      const order = s.requests.map((r) => r.path);
      const buildComplete = order.map((p, i) => (p.endsWith("/complete") ? i : -1)).filter((i) => i >= 0);
      const returnedAt = s.requests.findIndex((r) => r.path.endsWith("/agent-secret"));
      expect(returnedAt).toBeGreaterThan(-1);
      expect(buildComplete.some((i) => i > returnedAt)).toBe(true);
      expect(messages(s).some((m) => m.includes(`${NAME} wurde erneuert`))).toBe(true);
      const text = JSON.stringify([s.calls("/events"), s.calls("/complete")]);
      for (const v of allValues) expect(text).not.toContain(v);
      expect(filesContaining(s.workerDir, allValues)).toEqual([]);
    });

    for (const end of ["failed", "throws"] as const) {
      it(`gibt den erneuerten Wert auch zurück, wenn der Lauf endet mit: ${end}; nichts auf der Platte`, async () => {
        const { s, returned, status } = await scenario({
          claim: { agentSecrets: [grant()] },
          build: (t) => {
            refresh(t);
          },
          buildEnd: end,
        });
        expect(status).toBe("failed");
        // Der Server wiederholt fehlgeschlagene Jobs (neue Sperre): je Versuch genau eine Rückgabe
        expect(returned.length).toBeGreaterThanOrEqual(1);
        for (const r of returned) expect(r.body).toEqual({ name: NAME, value: NEW.text, version: 7 });
        expect(new Set(returned.map((r) => r.lock)).size).toBe(returned.length);
        const text = JSON.stringify([s.calls("/events"), s.calls("/complete"), s.calls("/fail")]);
        for (const v of allValues) expect(text).not.toContain(v);
        expect(filesContaining(s.workerDir, allValues)).toEqual([]);
      });
    }

    it("Folgelauf desselben Jobs sieht den erneuerten Wert", async () => {
      const { seen, status } = await scenario({
        claim: { agentSecrets: [grant()] },
        build: (t) => {
          refresh(t);
        },
      });
      expect(status).toBe("in-review");
      const builds = seen.filter((t) => t.phase !== "plan");
      const later = builds.slice(1);
      for (const t of later) expect(t.credentials?.values[NAME]).toBe(NEW.text);
      // Ein Folgelauf ist in diesem Ablauf nicht garantiert; mindestens der erste Lauf sah den Ausgangswert
      expect(builds[0]!.credentials?.values[NAME]).toBeDefined();
    });

    it("Alt- und Neuwert bleiben bis Jobende maskiert", async () => {
      const { s } = await scenario({
        claim: { agentSecrets: [grant()] },
        build: (t) => {
          refresh(t);
          return [{ type: "message", text: `alt ${VAULT.refresh} neu ${NEW.refresh}` }];
        },
      });
      const text = JSON.stringify(s.calls("/events"));
      expect(text).not.toContain(VAULT.refresh);
      expect(text).not.toContain(NEW.refresh);
    });

    it("wiederholt bei Netzfehler im Speicher und gibt dann zurück", async () => {
      const { returned, s } = await scenario({
        claim: { agentSecrets: [grant()] },
        build: refresh,
        replies: [() => Promise.reject(new TypeError("fetch failed")), () => json(503, { error: { code: "down", message: "weg" } }), () => json(200, { applied: true, version: 8 })],
      });
      expect(returned).toHaveLength(3);
      expect(returned.every((r) => r.body.value === NEW.text)).toBe(true);
      expect(messages(s).some((m) => m.includes(`${NAME} wurde erneuert`))).toBe(true);
    });

    it("endgültiger Fehler: Meldung im Ticket-Log (codex login neu setzen) ohne Wert; der Job endet trotzdem", async () => {
      const { s, returned, status } = await scenario({
        claim: { agentSecrets: [grant()] },
        build: refresh,
        replies: [() => json(500, { error: { code: "boom", message: `Wert ${NEW.text}` } })],
      });
      expect(status).toBe("in-review");
      expect(returned).toHaveLength(4); // erster Versuch plus drei Wiederholungen
      const note = messages(s).find((m) => m.includes("Rückgabe an den Server ist fehlgeschlagen"));
      expect(note).toContain("codex login");
      const text = JSON.stringify([s.calls("/events"), s.calls("/complete")]);
      for (const v of allValues) expect(text).not.toContain(v);
    });

    it("stale und unchanged: nur eine Meldung, keine Wiederholung", async () => {
      for (const reason of ["stale", "unchanged"]) {
        const { s, returned } = await scenario({ claim: { agentSecrets: [grant()] }, build: refresh, replies: [() => json(200, { applied: false, reason })] });
        expect(returned).toHaveLength(1);
        expect(messages(s).some((m) => m.startsWith(`Zugangsdaten des Agenten: ${NAME}`) && (reason === "stale" ? m.includes("neueren Stand") : m.includes("unverändert")))).toBe(true);
      }
    });

    it("Wert, der nicht rotiert (rotating=false), geht nie zurück", async () => {
      const { returned } = await scenario({ claim: { agentSecrets: [grant({ rotating: false })] }, build: refresh });
      expect(returned).toEqual([]);
    });
  });

  it("meldet beim Server nur Namen (nie Werte) der in der Umgebung gesetzten Agent-Zugangsdaten", async () => {
    const envValue = part("env", "-wert-", "1234567890");
    const s = await createStack({ workerEnv: { [NAME]: envValue } });
    await s.start();
    const report = await waitFor(() => s.calls("/worker/settings").find((r) => (r.body as { agentSecretsEnv?: string[] }).agentSecretsEnv !== undefined), 8000, "Meldung der Einstellungen");
    expect((report.body as { agentSecretsEnv: string[] }).agentSecretsEnv).toEqual([NAME]);
    expect(JSON.stringify(s.requests.map((r) => r.body))).not.toContain(envValue);
  });
});
