import { existsSync, readFileSync, utimesSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkBuilds,
  checkCodex,
  checkDataDir,
  checkDocker,
  checkGit,
  checkGithubAccess,
  checkImage,
  checkNode,
  checkPnpm,
  checkPorts,
  checkSecrets,
  compareVersions,
  fixWorkerToken,
  formatResults,
  githubRepoOf,
  parseVersion,
  realDeps,
  runDoctor,
  type DoctorDeps,
  type ExecResult,
} from "../src/doctor.js";
import { makeContext, write } from "./helpers.js";

const result = (stdout = "", code = 0, stderr = ""): ExecResult => ({ code, stdout, stderr });

function deps(over: Partial<DoctorDeps> = {}, handler: (file: string, args: string[]) => ExecResult = () => result()): DoctorDeps {
  return {
    exec: async (file, args) => handler(file, args),
    fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch,
    portFree: async () => true,
    nodeVersion: "22.12.0",
    ...over,
  };
}

describe("Versionen", () => {
  it("parseVersion und compareVersions", () => {
    expect(parseVersion("git version 2.48.1.windows.1")).toEqual([2, 48, 1]);
    expect(parseVersion("v22.0")).toEqual([22, 0, 0]);
    expect(parseVersion("nichts")).toBeUndefined();
    expect(compareVersions([2, 31, 0], [2, 31, 0])).toBe(0);
    expect(compareVersions([2, 30, 9], [2, 31, 0])).toBeLessThan(0);
    expect(compareVersions([3, 0, 0], [2, 99, 99])).toBeGreaterThan(0);
  });
});

describe("Werkzeuge", () => {
  it("Node: ab 22 ok, darunter Fehler mit Hinweis", () => {
    expect(checkNode(deps({ nodeVersion: "22.0.0" })).level).toBe("ok");
    expect(checkNode(deps({ nodeVersion: "24.8.0" })).level).toBe("ok");
    const old = checkNode(deps({ nodeVersion: "20.11.1" }));
    expect(old).toMatchObject({ level: "fail" });
    expect(old.hint).toContain("Node 22");
  });

  it("pnpm und Git: gefunden, zu alt, fehlt", async () => {
    expect((await checkPnpm(deps({}, () => result("9.15.0\n")))).level).toBe("ok");
    expect((await checkPnpm(deps({}, () => result("", 127, "nicht gefunden")))).level).toBe("fail");
    expect((await checkGit(deps({}, () => result("git version 2.48.1\n")))).level).toBe("ok");
    expect((await checkGit(deps({}, () => result("git version 2.31.0\n")))).level).toBe("ok");
    const old = await checkGit(deps({}, () => result("git version 2.30.2\n")));
    expect(old.level).toBe("fail");
    expect(old.detail).toContain("GIT_CONFIG_COUNT");
    expect((await checkGit(deps({}, () => result("", 127)))).level).toBe("fail");
  });

  it("Docker: erreichbar, Dienst aus, nicht installiert", async () => {
    expect((await checkDocker(deps({}, () => result("28.0.4\n")))).level).toBe("ok");
    const off = await checkDocker(deps({}, () => result("", 1, "Cannot connect to the Docker daemon")));
    expect(off).toMatchObject({ level: "fail" });
    expect(off.hint).toContain("Docker Desktop");
    expect((await checkDocker(deps({}, () => result("", 127)))).detail).toContain("nicht gefunden");
  });
});

describe("Codex (nur wenn eingerichtet)", () => {
  const codexDocker = (version: string) => (_f: string, args: string[]): ExecResult => (args.includes("codex") ? result(`codex-cli ${version}\n`) : result());

  it("ohne Secret und ohne Eintrag in worker-plugins.json: keine Prüfung, kein Rauschen", async () => {
    const calls: string[][] = [];
    expect(await checkCodex(makeContext(), deps({}, (_f, a) => (calls.push(a), result())), true, true)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("Secret gesetzt, Version passt: ok; falsche Version: Fehler; Secret fehlt, aber Plugin konfiguriert: Hinweis", async () => {
    const ctx = makeContext({ CODEX_AUTH_JSON: "{}" });
    const ok = await checkCodex(ctx, deps({}, codexDocker("0.174.0")), true, true);
    expect(ok.map((r) => [r.id, r.level])).toEqual([["secret-CODEX_AUTH_JSON", "ok"], ["image-codex", "ok"]]);
    const wrong = await checkCodex(ctx, deps({}, codexDocker("0.1.0")), true, true);
    expect(wrong[1]).toMatchObject({ level: "fail" });
    expect(wrong[1]?.detail).toMatch(/0\.1\.0.*0\.174\.0/);
    const configured = makeContext({}, { "worker-plugins.json": JSON.stringify({ "@quine/plugin-agent-codex": { imageVersion: "0.175.0" } }) });
    const r = await checkCodex(configured, deps({}, codexDocker("0.175.0")), true, true);
    expect(r[0]).toMatchObject({ level: "warn" });
    expect(r[0]?.hint).toContain("codex login");
    expect(r[1]?.level).toBe("ok");
    expect((await checkCodex(ctx, deps(), false, false))[1]?.level).toBe("warn");
  });
});

describe("Sandbox-Image", () => {
  const dockerHandler = (opts: { present: boolean; version?: string; runFails?: boolean }) => (_file: string, args: string[]): ExecResult => {
    if (args[0] === "image") return opts.present ? result("sha256:abc\n") : result("", 1, "No such image");
    if (args[0] === "run") return opts.runFails ? result("", 125, "exec: claude: not found") : result(`${opts.version ?? "2.1.330"} (Claude Code)\n`);
    return result();
  };

  it("Image fehlt: Hinweis, dass es beim ersten Lauf gebaut wird (Dockerfile da)", async () => {
    const ctx = makeContext();
    write(join(ctx.root, "plugins", "sandbox-docker", "image", "Dockerfile"));
    const r = await checkImage(ctx, deps({}, dockerHandler({ present: false })), true);
    expect(r.level).toBe("warn");
    expect(r.hint).toContain("gebaut");
  });

  it("Image fehlt und kein Dockerfile: Fehler", async () => {
    const r = await checkImage(makeContext(), deps({}, dockerHandler({ present: false })), true);
    expect(r.level).toBe("fail");
  });

  it("Image da mit passender claude-Version: ok; andere Version: Fehler mit docker rmi; claude fehlt: Fehler", async () => {
    const ctx = makeContext();
    expect((await checkImage(ctx, deps({}, dockerHandler({ present: true })), true)).level).toBe("ok");
    const wrong = await checkImage(ctx, deps({}, dockerHandler({ present: true, version: "2.0.1" })), true);
    expect(wrong).toMatchObject({ level: "fail" });
    expect(wrong.detail).toMatch(/2\.0\.1.*2\.1\.330/);
    expect(wrong.hint).toContain("docker rmi");
    expect((await checkImage(ctx, deps({}, dockerHandler({ present: true, runFails: true })), true)).level).toBe("fail");
  });

  it("imageVersion und Image aus worker-plugins.json gelten", async () => {
    const ctx = makeContext({}, { "worker-plugins.json": JSON.stringify({ "@quine/plugin-agent-claude-code": { imageVersion: "2.2.0" }, "@quine/plugin-sandbox-docker": { image: "mein-image:1" } }) });
    const seen: string[][] = [];
    const r = await checkImage(ctx, deps({}, (_f, args) => (seen.push(args), dockerHandler({ present: true, version: "2.2.0" })("docker", args))), true);
    expect(r.level).toBe("ok");
    expect(seen.flat()).toContain("mein-image:1");
  });

  it("ungültiger Image-Name wird nicht an Docker gegeben; ohne Docker nur ein Hinweis", async () => {
    const ctx = makeContext({}, { "worker-plugins.json": JSON.stringify({ "@quine/plugin-sandbox-docker": { image: "x; rm -rf /" } }) });
    const calls: string[][] = [];
    expect((await checkImage(ctx, deps({}, (_f, a) => (calls.push(a), result())), true)).level).toBe("fail");
    expect(calls).toEqual([]);
    expect((await checkImage(makeContext(), deps(), false)).level).toBe("warn");
  });
});

describe("Datenordner und Secrets", () => {
  it("beschreibbar: ok; fehlt: Fehler, mit --fix angelegt; unbeschreibbar (Datei statt Ordner): Fehler", () => {
    const ctx = makeContext();
    expect(checkDataDir(ctx, false).level).toBe("ok");
    const missing = makeContext();
    const dir = join(missing.tmp, "neu", "daten");
    const m = { ...missing, dataDir: dir };
    expect(checkDataDir(m, false).level).toBe("fail");
    expect(checkDataDir(m, true).level).toBe("ok");
    expect(existsSync(dir)).toBe(true);
    write(join(ctx.tmp, "datei"), "x");
    expect(checkDataDir({ ...ctx, dataDir: join(ctx.tmp, "datei", "unter") }, true).level).toBe("fail");
  });

  it("Secrets: nur gesetzt oder nicht gesetzt; der Wert steht nirgends in der Ausgabe", () => {
    const ctx = makeContext({ CLAUDE_CODE_OAUTH_TOKEN: "claude-geheim-9876", GITHUB_TOKEN: "" });
    const results = checkSecrets(ctx);
    expect(results.map((r) => [r.label, r.level])).toEqual([
      ["QUINE_WORKER_TOKEN", "fail"],
      ["CLAUDE_CODE_OAUTH_TOKEN", "ok"],
      ["GITHUB_TOKEN", "fail"],
    ]);
    expect(formatResults(results, false)).not.toContain("claude-geheim-9876");
    expect(JSON.stringify(results)).not.toContain("claude-geheim-9876");
    expect(results[0]?.hint).toContain("--fix");
  });

  it("fixWorkerToken: erzeugt ein zufälliges Token in der .env, ohne Vorhandenes anzutasten; beim zweiten Mal nichts", () => {
    const ctx = makeContext({}, { ".env": "GITHUB_TOKEN=abc" }); // ohne Zeilenende am Ende
    expect(fixWorkerToken(ctx)).toBe(true);
    const text = readFileSync(ctx.envFile, "utf8");
    expect(text).toMatch(/^GITHUB_TOKEN=abc\nQUINE_WORKER_TOKEN=[0-9a-f]{64}\n$/);
    expect(ctx.env["QUINE_WORKER_TOKEN"]).toMatch(/^[0-9a-f]{64}$/);
    expect(fixWorkerToken(ctx)).toBe(false);
    expect(readFileSync(ctx.envFile, "utf8")).toBe(text);
    const other = makeContext();
    fixWorkerToken(other);
    expect(other.env["QUINE_WORKER_TOKEN"]).not.toBe(ctx.env["QUINE_WORKER_TOKEN"]);
  });

  it("fixWorkerToken legt den Datenordner an", () => {
    const base = makeContext();
    const ctx = { ...base, dataDir: join(base.tmp, "frisch"), envFile: join(base.tmp, "frisch", ".env") };
    expect(fixWorkerToken(ctx)).toBe(true);
    expect(existsSync(ctx.envFile)).toBe(true);
  });
});

describe("GitHub-Zugriff", () => {
  const ctxWith = (env = {}) => makeContext({ GITHUB_TOKEN: "ghp_geheim_123456", ...env });
  const respond = (status: number, body: unknown = {}): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

  it("githubRepoOf", () => {
    expect(githubRepoOf("https://github.com/acme/widgets")).toBe("acme/widgets");
    expect(githubRepoOf("https://github.com/acme/widgets.git/")).toBe("acme/widgets");
    expect(githubRepoOf("https://gitlab.com/acme/widgets")).toBeUndefined();
    expect(githubRepoOf("https://github.com/acme")).toBeUndefined();
  });

  it("ohne Token: Hinweis; ohne bekannte Repos: ok mit Erklärung", async () => {
    expect((await checkGithubAccess(makeContext(), deps(), ["a/b"]))[0]?.level).toBe("warn");
    const none = await checkGithubAccess(ctxWith(), deps({ fetch: (async () => Promise.reject(new Error("aus"))) as typeof fetch }), []);
    expect(none).toHaveLength(1);
    expect(none[0]).toMatchObject({ level: "ok" });
    expect(none[0]?.detail).toContain("Server läuft nicht");
  });

  it("Antworten von GitHub: Zugriff, nur lesend, falscher Name oder kein Zugriff, ungültiges Token, Netzfehler", async () => {
    const run = async (f: typeof fetch) => (await checkGithubAccess(ctxWith(), deps({ fetch: f }), ["acme/widgets"]))[0];
    expect(await run(respond(200, { permissions: { push: true } }))).toMatchObject({ level: "ok", detail: "Zugriff ok" });
    expect(await run(respond(200, { permissions: { push: false } }))).toMatchObject({ level: "fail" });
    expect(await run(respond(404))).toMatchObject({ level: "fail" });
    expect(await run(respond(403))).toMatchObject({ level: "fail" });
    expect(await run(respond(401))).toMatchObject({ level: "fail" });
    expect(await run(respond(500))).toMatchObject({ level: "warn" });
    expect(await run((async () => Promise.reject(new Error("getaddrinfo ENOTFOUND"))) as typeof fetch)).toMatchObject({ level: "warn" });
  });

  it("Repos der Projekte des laufenden Servers werden mitgeprüft (mit UI-Token); das GitHub-Token steht in keiner Ausgabe", async () => {
    const urls: string[] = [];
    const auth: (string | undefined)[] = [];
    const f = (async (input: string, init?: RequestInit) => {
      urls.push(String(input));
      auth.push((init?.headers as Record<string, string> | undefined)?.["authorization"]);
      if (String(input).endsWith("/api/projects")) return new Response(JSON.stringify([{ repoUrl: "https://github.com/acme/widgets" }, { repoUrl: "https://gitlab.com/x/y" }]));
      return new Response(JSON.stringify({ permissions: { push: true } }));
    }) as unknown as typeof fetch;
    const ctx = ctxWith({ QUINE_UI_TOKEN: "ui-geheim-777777" });
    const results = await checkGithubAccess(ctx, deps({ fetch: f }), ["extra/repo"]);
    expect(results.map((r) => r.label)).toEqual(["GitHub-Zugriff extra/repo", "GitHub-Zugriff acme/widgets"]);
    expect(urls).toContain("https://api.github.com/repos/extra/repo");
    expect(auth[0]).toBe("Bearer ui-geheim-777777");
    expect(formatResults(results, false)).not.toMatch(/ghp_geheim|ui-geheim/);
  });
});

describe("Ports", () => {
  it("frei, belegt, belegt durch Quine selbst", async () => {
    const ctx = makeContext();
    expect((await checkPorts(ctx, deps({ portFree: async () => true }))).every((r) => r.level === "ok")).toBe(true);
    const busy = await checkPorts(ctx, deps({ portFree: async () => false, fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch }));
    expect(busy.map((r) => r.level)).toEqual(["warn", "warn"]);
    expect(busy[0]?.hint).toContain("QUINE_PORT");
    expect(busy[1]?.hint).toContain("QUINE_WEB_PORT");
    const self = await checkPorts(ctx, deps({ portFree: async () => false, fetch: (async () => new Response("{}")) as typeof fetch }));
    expect(self[0]?.detail).toContain("Quine läuft schon");
  });

  it("echte Prüfung: ein belegter Port wird erkannt", async () => {
    const server = net.createServer();
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
    try {
      expect(await realDeps.portFree(port)).toBe(false);
    } finally {
      await new Promise((r) => server.close(r));
    }
    expect(await realDeps.portFree(port)).toBe(true);
  });
});

describe("Build aktuell (Entscheidung 0005: dist/ vor Quelle)", () => {
  const touch = (path: string, seconds: number): void => utimesSync(path, seconds, seconds);

  function layout(rootDir: string) {
    write(join(rootDir, "packages", "core", "src", "index.ts"));
    write(join(rootDir, "packages", "core", "package.json"));
    write(join(rootDir, "packages", "core", "dist", "index.js"));
    write(join(rootDir, "apps", "web", "src", "app.tsx"));
    write(join(rootDir, "apps", "web", ".next", "BUILD_ID"));
    write(join(rootDir, "plugins", "x", "src", "index.ts"));
    write(join(rootDir, "plugins", "x", "dist", "index.js"));
  }

  it("alles neuer als die Quellen: ok", () => {
    const { root } = makeContext();
    layout(root);
    const old = Date.now() / 1000 - 1000;
    for (const p of ["packages/core/src/index.ts", "packages/core/package.json", "apps/web/src/app.tsx", "plugins/x/src/index.ts"]) touch(join(root, p), old);
    expect(checkBuilds(root).level).toBe("ok");
  });

  it("eine Quelle ist neuer als dist/: Fehler mit Namen und pnpm -r build", () => {
    const { root } = makeContext();
    layout(root);
    const now = Date.now() / 1000;
    for (const p of ["packages/core/dist/index.js", "plugins/x/dist/index.js", "apps/web/.next/BUILD_ID"]) touch(join(root, p), now - 100);
    for (const p of ["packages/core/src/index.ts", "packages/core/package.json", "apps/web/src/app.tsx", "plugins/x/src/index.ts"]) touch(join(root, p), now - 500);
    touch(join(root, "plugins/x/src/index.ts"), now); // später geändert
    write(join(root, "plugins", "x", "src", "neu.ts"));
    const r = checkBuilds(root);
    expect(r).toMatchObject({ level: "fail", hint: "pnpm -r build" });
    expect(r.detail).toContain("plugins/x");
    expect(r.detail).not.toContain("core");
  });

  it("nicht gebaut: Fehler; Tests und node_modules zählen nicht als Quelle", () => {
    const { root } = makeContext();
    write(join(root, "packages", "core", "src", "index.ts"));
    expect(checkBuilds(root)).toMatchObject({ level: "fail", hint: "pnpm install && pnpm -r build" });
    layout(root);
    const old = Date.now() / 1000 - 1000;
    for (const p of ["packages/core/src/index.ts", "packages/core/package.json", "apps/web/src/app.tsx", "plugins/x/src/index.ts"]) touch(join(root, p), old);
    write(join(root, "packages", "core", "node_modules", "dep", "index.js"));
    write(join(root, "packages", "core", "src", "test", "x.ts")); // test/ im Quellordner wird übersprungen
    expect(checkBuilds(root).level).toBe("ok");
  });
});

describe("runDoctor", () => {
  it("gesamter Lauf mit --fix: Datenordner und Worker-Token werden angelegt und gemeldet; Bericht je Punkt", async () => {
    const base = makeContext();
    const ctx = { ...base, dataDir: join(base.tmp, "neu"), envFile: join(base.tmp, "neu", ".env") };
    const { results, fixes } = await runDoctor(ctx, { fix: true, deps: deps({ nodeVersion: "24.0.0" }, (file) => (file === "git" ? result("git version 2.48.1") : file === "pnpm" ? result("9.15.0") : result("28.0.0"))) });
    expect(fixes.join(" ")).toContain("Datenordner");
    expect(fixes.join(" ")).toContain("QUINE_WORKER_TOKEN erzeugt");
    expect(results.find((r) => r.label === "QUINE_WORKER_TOKEN")?.level).toBe("ok");
    expect(results.find((r) => r.label === "Datenordner")?.level).toBe("ok");
    const text = formatResults(results, false);
    expect(text).toContain("Node.js");
    expect(text).toMatch(/→ /); // mindestens ein Hinweis, was zu tun ist
    expect(text).not.toContain(readFileSync(ctx.envFile, "utf8").split("=")[1]?.trim() ?? "###");
  });

  it("ohne --fix wird nichts angelegt", async () => {
    const base = makeContext();
    const ctx = { ...base, dataDir: join(base.tmp, "leer"), envFile: join(base.tmp, "leer", ".env") };
    const { fixes } = await runDoctor(ctx, { deps: deps() });
    expect(fixes).toEqual([]);
    expect(existsSync(ctx.dataDir)).toBe(false);
  });

  it("formatResults: ok-Zeilen ohne Hinweis, Fehler mit Pfeil, Schlusszeile", () => {
    const text = formatResults(
      [
        { id: "a", label: "A", level: "ok", detail: "gut" },
        { id: "b", label: "B", level: "fail", detail: "kaputt", hint: "reparieren" },
        { id: "c", label: "C", level: "warn", detail: "naja", hint: "ansehen" },
      ],
      false,
    );
    expect(text).toMatch(/ok +A +gut/);
    expect(text).toContain("→ reparieren");
    expect(text).toContain("1 Punkt(e) müssen behoben werden, 1 Hinweis(e).");
    expect(formatResults([{ id: "a", label: "A", level: "ok", detail: "gut" }], false)).toContain("Alles in Ordnung");
  });
});
