import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StartError, buildServices, preflight, waitForHealth, webAccessProblem } from "../src/start.js";
import { makeContext, write } from "./helpers.js";

const SECRETS = { CLAUDE_CODE_OAUTH_TOKEN: "claude-geheim-1234", GITHUB_TOKEN: "github-geheim-1234", QUINE_WORKER_TOKEN: "worker-geheim-1234", ANTHROPIC_API_KEY: "api-geheim-1234" };

function built(root: string): void {
  write(join(root, "apps", "server", "dist", "main.js"));
  write(join(root, "apps", "worker", "dist", "main.js"));
  write(join(root, "apps", "web", ".next", "BUILD_ID"));
}

describe("Dienste", () => {
  const ctx = makeContext({ ...SECRETS, QUINE_UI_TOKEN: "ui-geheim-1234", QUINE_WEB_PASSWORD: "pw-geheim-1234", QUINE_PORT: "4001", QUINE_WEB_PORT: "4000", SOMETHING: "x" });
  const { server, worker, web } = buildServices(ctx);

  it("drei Prozesse aus dem Build mit eigenen Farben und dem Hauptverzeichnis bzw. apps/web als Arbeitsordner", () => {
    expect(server.args[0]).toBe(join(ctx.root, "apps", "server", "dist", "main.js"));
    expect(worker.args[0]).toBe(join(ctx.root, "apps", "worker", "dist", "main.js"));
    expect(web.args[0]).toBe(join(ctx.root, "apps", "web", "scripts", "run.mjs"));
    expect(new Set([server.color, worker.color, web.color]).size).toBe(3);
    expect(web.cwd).toBe(join(ctx.root, "apps", "web"));
    expect([server.name, worker.name, web.name]).toEqual(["server", "worker", "web"]);
  });

  it("gemeinsamer Datenordner und Adressen für alle", () => {
    for (const s of [server, worker]) {
      expect(s.env["QUINE_DATA_DIR"]).toBe(ctx.dataDir);
      expect(s.env["QUINE_SERVER_URL"]).toBe("http://127.0.0.1:4001");
      expect(s.env["QUINE_PORT"]).toBe("4001");
    }
    expect(web.env["QUINE_SERVER_URL"]).toBe("http://127.0.0.1:4001");
    expect(web.env["QUINE_WEB_PORT"]).toBe("4000");
    expect(server.env["QUINE_WEB_ORIGIN"]).toBe("http://localhost:4000,http://127.0.0.1:4000");
  });

  it("Secrets nur dort, wo sie gebraucht werden: Server ohne Claude-Token, Worker mit allen, Web-UI mit keinem", () => {
    expect(server.env["GITHUB_TOKEN"]).toBe(SECRETS.GITHUB_TOKEN);
    expect(server.env["QUINE_WORKER_TOKEN"]).toBe(SECRETS.QUINE_WORKER_TOKEN);
    expect(server.env["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(server.env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(worker.env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(SECRETS.CLAUDE_CODE_OAUTH_TOKEN);
    expect(worker.env["GITHUB_TOKEN"]).toBe(SECRETS.GITHUB_TOKEN);
    expect(JSON.stringify(web.env)).not.toMatch(/claude-geheim|github-geheim|worker-geheim|api-geheim/);
    expect(web.env["QUINE_UI_TOKEN"]).toBe("ui-geheim-1234"); // das braucht die Web-UI, um mit dem Server zu sprechen
    expect(web.env["QUINE_WEB_PASSWORD"]).toBe("pw-geheim-1234");
    expect(web.env["SOMETHING"]).toBeUndefined();
  });

  it("ein gesetztes QUINE_WEB_ORIGIN bleibt", () => {
    const own = buildServices(makeContext({ QUINE_WEB_ORIGIN: "https://quine.example.org" }));
    expect(own.server.env["QUINE_WEB_ORIGIN"]).toBe("https://quine.example.org");
  });
});

describe("preflight", () => {
  it("ohne Build: Meldung nennt, was fehlt, und den Befehl", () => {
    const ctx = makeContext({ QUINE_WORKER_TOKEN: "t" });
    const error = (() => {
      try {
        preflight(ctx);
      } catch (e) {
        return e as StartError;
      }
    })();
    expect(error).toBeInstanceOf(StartError);
    expect(error?.message).toMatch(/Server, Worker, Web-UI/);
    expect(error?.hints).toContain("pnpm -r build");
  });

  it("ohne QUINE_WORKER_TOKEN: Hinweis auf doctor --fix", () => {
    const ctx = makeContext();
    built(ctx.root);
    expect(() => preflight(ctx)).toThrow(/QUINE_WORKER_TOKEN/);
    try {
      preflight(ctx);
    } catch (e) {
      expect((e as StartError).hints.join(" ")).toContain("doctor --fix");
    }
  });

  it("Web-UI außerhalb von 127.0.0.1 ohne Passwort: kein Start; mit Passwort geht es", () => {
    const ctx = makeContext({ QUINE_WORKER_TOKEN: "t", QUINE_WEB_HOST: "0.0.0.0" });
    built(ctx.root);
    expect(() => preflight(ctx)).toThrow(/QUINE_WEB_PASSWORD/);
    const ok = makeContext({ QUINE_WORKER_TOKEN: "t", QUINE_WEB_HOST: "0.0.0.0", QUINE_WEB_PASSWORD: "pw" });
    built(ok.root);
    expect(() => preflight(ok)).not.toThrow();
  });

  it("alles da: kein Fehler", () => {
    const ctx = makeContext({ QUINE_WORKER_TOKEN: "t" });
    built(ctx.root);
    expect(() => preflight(ctx)).not.toThrow();
  });

  it("webAccessProblem entspricht der Regel der Web-UI", () => {
    expect(webAccessProblem({})).toBeUndefined();
    expect(webAccessProblem({ QUINE_WEB_HOST: "localhost" })).toBeUndefined();
    expect(webAccessProblem({ QUINE_WEB_HOST: "::" })).toContain("QUINE_WEB_PASSWORD");
    expect(webAccessProblem({ QUINE_WEB_HOST: "::", QUINE_WEB_PASSWORD: " " })).toContain("QUINE_WEB_PASSWORD");
    expect(webAccessProblem({ QUINE_WEB_HOST: "::", QUINE_WEB_PASSWORD: "x" })).toBeUndefined();
  });
});

describe("waitForHealth", () => {
  it("wartet, bis /health antwortet", async () => {
    let calls = 0;
    const ok = await waitForHealth("http://x", {
      fetchFn: (async () => (++calls < 3 ? Promise.reject(new Error("noch nicht")) : new Response("{}"))) as typeof fetch,
      sleep: async () => undefined,
    });
    expect(ok).toBe(true);
    expect(calls).toBe(3);
  });

  it("gibt nach der Frist false zurück; bricht ab, wenn nichts mehr gewollt ist", async () => {
    expect(await waitForHealth("http://x", { timeoutMs: 20, fetchFn: (async () => Promise.reject(new Error("x"))) as typeof fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) })).toBe(false);
    expect(await waitForHealth("http://x", { fetchFn: (async () => new Response("{}")) as typeof fetch, stillWanted: () => false })).toBe(false);
  });
});
