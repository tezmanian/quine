import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SpawnedProcess } from "@quine/plugin-sdk";
import { DEFAULT_PREVIEW, MAX_PREVIEW_ROUTES, SCREENSHOT_SCRIPT, imagePath, isPng, matchPath, parsePreviewSettings, parseRoutes, previewEnv, readCloneFile, resolveRoutes, runPreview, type PreviewWorkspace } from "../src/preview.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-image-data")]);

describe("Routen aus Datei-Mustern", () => {
  it("liest Zeilen, übergeht ungültige mit Hinweis", () => {
    const r = parseRoutes("/start\napps/web/src/app/settings/** => /settings, /settings/profile\nhttp://evil/x\n/a, /b\nx/** => /ok\n../x => /y\n");
    expect(r.rules).toEqual([{ paths: ["/start"] }, { pattern: "apps/web/src/app/settings/**", paths: ["/settings", "/settings/profile"] }, { pattern: "x/**", paths: ["/ok"] }]);
    expect(r.notices).toEqual(["preview.routes: Zeile 3 ist ungültig und wird übergangen", "preview.routes: Zeile 4 ist ungültig und wird übergangen", "preview.routes: Zeile 6 ist ungültig und wird übergangen"]);
  });

  it("Zuordnung gilt nur bei passender Änderung", () => {
    const { rules } = parseRoutes("apps/web/src/app/settings/** => /settings\napps/web/src/app/board/** => /board, /board/x");
    expect(resolveRoutes(rules, ["apps/web/src/app/settings/page.tsx"]).routes).toEqual(["/settings"]);
    expect(resolveRoutes(rules, ["apps/web/src/app/settings/a.tsx", "apps/web/src/app/board/b.tsx"]).routes).toEqual(["/settings", "/board", "/board/x"]);
    expect(resolveRoutes(rules, ["README.md"]).routes).toEqual([]);
    expect(resolveRoutes(rules, []).routes).toEqual([]);
  });

  it("reine Pfadliste: jede Änderung; Mischform: Pfade nur mit Treffer; Duplikate; Obergrenze", () => {
    expect(resolveRoutes(parseRoutes("/a\n/b\n/a").rules, ["x.ts"]).routes).toEqual(["/a", "/b"]);
    const mixed = parseRoutes("/home\nweb/** => /web").rules;
    expect(resolveRoutes(mixed, ["server/x.ts"]).routes).toEqual([]);
    expect(resolveRoutes(mixed, ["web/x.ts"]).routes).toEqual(["/home", "/web"]);
    const many = parseRoutes(Array.from({ length: 20 }, (_, i) => `/r${i}`).join("\n")).rules;
    const r = resolveRoutes(many, ["x"]);
    expect(r.routes).toHaveLength(MAX_PREVIEW_ROUTES);
    expect(r.dropped).toBe(20 - MAX_PREVIEW_ROUTES);
  });

  it("Muster-Abgleich und Bildnamen", () => {
    expect(matchPath("a/**/c.tsx", "a/b/d/c.tsx")).toBe(true);
    expect(matchPath("a/*.css", "a/b/c.css")).toBe(false);
    expect(imagePath("after", 0, "/settings/profile?x=1", "narrow")).toBe("preview/after/01-settings-profile-narrow.png");
    expect(imagePath("before", 11, "/", "desktop")).toBe("preview/before/12-start-desktop.png");
  });

  it("Einstellungen: Standard aus, ungültige Werte zählen als nicht gesetzt", () => {
    expect(parsePreviewSettings({})).toEqual(DEFAULT_PREVIEW);
    const s = parsePreviewSettings({ "preview.enabled": true, "preview.command": " pnpm start ", "preview.port": 80, "preview.timeoutMinutes": 5, "preview.loginSecret": "a b" });
    expect(parsePreviewSettings({ "preview.loginSecret": "GIT_TOKEN" }).loginSecret).toBe("");
    expect(parsePreviewSettings({ "preview.loginSecret": "PREVIEW_ACC" }).loginSecret).toBe("PREVIEW_ACC");
    expect(s).toMatchObject({ enabled: true, command: "pnpm start", port: 3000, timeoutMs: 300_000, loginSecret: "" });
  });
});

interface FakeOptions {
  /** Port erreichbar nach so vielen Abfragen (Infinity = nie) */
  upAfter?: number;
  serverExits?: number;
  shotFails?: boolean;
  worktreeFails?: boolean;
  shotOutput?: string;
  plantSymlink?: boolean;
}

function fakeWorkspace(options: FakeOptions = {}) {
  const host = mkdtempSync(join(tmpdir(), "quine-preview-"));
  const log: { cmd: string[]; env?: Record<string, string>; stdin?: string }[] = [];
  const killed: string[] = [];
  let probes = 0;
  let clock = 0;
  const proc = (name: string, lines: string[], code: number, onKill?: () => void): SpawnedProcess => {
    let resolveWait: (v: { code: number }) => void = () => undefined;
    const waited = new Promise<{ code: number }>((r) => (resolveWait = r));
    let release: () => void = () => undefined;
    const open = new Promise<void>((r) => (release = r));
    if (name !== "server" || options.serverExits !== undefined) {
      queueMicrotask(() => resolveWait({ code }));
      release();
    }
    return {
      lines: (async function* () {
        for (const l of lines) yield l;
        await open;
      })(),
      stderr: () => "",
      wait: () => waited,
      kill: async () => {
        killed.push(name);
        onKill?.();
        resolveWait({ code: 143 });
        release();
      },
    };
  };
  const ws: PreviewWorkspace = {
    path: "/workspace",
    hostPath: host,
    exec: async (cmd) => {
      log.push({ cmd });
      if (cmd[0] === "node" && cmd[1] === "-e") return { code: ++probes > (options.upAfter ?? 0) ? 0 : 1, stdout: "", stderr: "" };
      if (cmd.includes("worktree") && cmd.includes("add")) return { code: options.worktreeFails ? 128 : 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    spawn: (cmd, opts) => {
      log.push({ cmd, ...(opts?.env ? { env: opts.env } : {}), ...(opts?.stdin ? { stdin: opts.stdin } : {}) });
      if (cmd[0] === "node" && cmd[1] === "-") {
        const job = JSON.parse(opts?.env?.QUINE_PREVIEW_JOB ?? "{}") as { outDir: string; routes: { route: string; files: Record<string, string> }[]; viewports: { name: string }[] };
        const side = job.outDir.endsWith("before") ? "before" : "after";
        const results: unknown[] = [];
        for (const r of job.routes) {
          for (const vp of job.viewports) {
            if (options.shotFails) {
              results.push({ route: r.route, viewport: vp.name, ok: false, error: "Timeout 30000ms exceeded" });
              continue;
            }
            const rel = `.quine/preview-out/${side}/${r.files[vp.name]}`;
            mkdirSync(join(host, rel, ".."), { recursive: true });
            if (options.plantSymlink && vp.name === "narrow") symlinkSync("/etc/passwd", join(host, rel));
            else writeFileSync(join(host, rel), PNG);
            results.push({ route: r.route, viewport: vp.name, ok: true, status: 200 });
          }
        }
        return proc("shooter", [options.shotOutput ?? `QUINE_PREVIEW_RESULT ${JSON.stringify(results)}`], 0);
      }
      return proc("server", ["listening"], options.serverExits ?? 0);
    },
  };
  return { ws, log, killed, host, advance: (ms: number) => (clock += ms), clock: () => clock };
}

const settings = { command: "pnpm --filter web start", port: 4100, timeoutMs: 60_000, baseline: false };
const base = (f: ReturnType<typeof fakeWorkspace>, extra = {}) => ({
  ws: f.ws,
  settings,
  routes: ["/settings", "/board"],
  notice: () => undefined,
  now: f.clock,
  sleep: async (ms: number) => void f.advance(ms),
  ...extra,
});

describe("runPreview", () => {
  it("Start, Bilder (Desktop + schmal) und Stopp", async () => {
    const f = fakeWorkspace({ upAfter: 2 });
    const notices: string[] = [];
    const r = await runPreview(base(f, { notice: (t: string) => notices.push(t) }));
    expect(r.manifest.status).toBe("ok");
    expect(r.manifest.routes.map((x) => x.route)).toEqual(["/settings", "/board"]);
    expect(r.manifest.routes[0]?.shots.map((s) => [s.viewport, s.width, s.state, s.after])).toEqual([
      ["desktop", 1280, "ok", "preview/after/01-settings-desktop.png"],
      ["narrow", 390, "ok", "preview/after/01-settings-narrow.png"],
    ]);
    expect(r.files.map((x) => x.path).sort()).toEqual(["preview/after/01-settings-desktop.png", "preview/after/01-settings-narrow.png", "preview/after/02-board-desktop.png", "preview/after/02-board-narrow.png"]);
    expect(r.files.every((x) => isPng(x.data))).toBe(true);
    expect(notices).toEqual([]);
    // Server wurde beendet und der Port nachgeräumt (SIGKILL-Pfad)
    expect(f.killed).toContain("server");
    expect(f.log.some((l) => l.cmd.join(" ").includes("fuser -k -KILL"))).toBe(true);
  });

  it("Umgebung des Servers enthält nur die ausdrücklichen Variablen, keine Secrets", async () => {
    process.env.QUINE_WORKER_TOKEN = "super-secret-token-value";
    const f = fakeWorkspace();
    await runPreview(base(f));
    const server = f.log.find((l) => l.cmd[0] === "bash" && l.env);
    expect(server?.env).toEqual(previewEnv(4100));
    expect(Object.keys(server?.env ?? {}).sort()).toEqual(["CI", "HOST", "HOSTNAME", "NEXT_TELEMETRY_DISABLED", "NODE_ENV", "PORT"]);
    expect(JSON.stringify(f.log)).not.toContain("super-secret-token-value");
    // der Server lauscht nur lokal; der Browser darf nur 127.0.0.1:<port> laden
    expect(server?.env?.HOST).toBe("127.0.0.1");
    expect(SCREENSHOT_SCRIPT).toContain('u.hostname === "127.0.0.1"');
    expect(SCREENSHOT_SCRIPT).toContain("route.abort()");
    delete process.env.QUINE_WORKER_TOKEN;
  });

  it("Zeitlimit: Port nie erreichbar ⇒ Hinweis, Server beendet, kein Wurf", async () => {
    const f = fakeWorkspace({ upAfter: Number.POSITIVE_INFINITY });
    const notices: string[] = [];
    const r = await runPreview(base(f, { notice: (t: string) => notices.push(t) }));
    expect(r.manifest.status).toBe("failed");
    expect(r.files).toEqual([]);
    expect(notices.join("\n")).toContain("Der Server war vor Ablauf der Zeit nicht erreichbar");
    expect(f.killed).toContain("server");
    expect(f.clock()).toBeGreaterThanOrEqual(60_000);
  });

  it("Fehler beim Start (Server beendet sich) ⇒ Hinweis statt Abbruch", async () => {
    const f = fakeWorkspace({ upAfter: Number.POSITIVE_INFINITY, serverExits: 1 });
    const notices: string[] = [];
    const r = await runPreview(base(f, { notice: (t: string) => notices.push(t) }));
    expect(r.manifest.status).toBe("failed");
    expect(notices[0]).toContain("beendet");
    expect(notices[0]).toContain("Code 1");
    expect(f.killed).toContain("server");
  });

  it("Fehler beim Screenshot ⇒ Bild als fehlgeschlagen, Rest bleibt", async () => {
    const f = fakeWorkspace({ shotFails: true });
    const r = await runPreview(base(f));
    expect(r.manifest.status).toBe("failed");
    expect(r.manifest.routes[0]?.shots[0]).toMatchObject({ state: "failed", note: "Timeout 30000ms exceeded" });
    expect(f.killed).toContain("server");
  });

  it("Browser ohne Ergebnis ⇒ Hinweis", async () => {
    const f = fakeWorkspace({ shotOutput: "irgendwas" });
    const notices: string[] = [];
    const r = await runPreview(base(f, { notice: (t: string) => notices.push(t) }));
    expect(r.manifest.status).toBe("failed");
    expect(notices[0]).toContain("Der Browser lieferte kein Ergebnis");
  });

  it("Symlink als Bild im Klon wird nicht gelesen", async () => {
    const f = fakeWorkspace({ plantSymlink: true });
    const r = await runPreview(base(f));
    expect(r.manifest.status).toBe("partial");
    expect(r.manifest.routes[0]?.shots[1]).toMatchObject({ viewport: "narrow", state: "failed", note: "Bild nicht lesbar" });
    expect(r.files.some((x) => x.path.endsWith("narrow.png"))).toBe(false);
  });

  it("Vorher/nachher: zweiter Worktree, Bilder unter before/, Worktree wird entfernt", async () => {
    const f = fakeWorkspace();
    const r = await runPreview(base(f, { settings: { ...settings, baseline: true }, prepareBaseline: "pnpm install" }));
    expect(r.manifest.baseline).toBe("ok");
    expect(r.manifest.routes[0]?.shots[0]).toMatchObject({ after: "preview/after/01-settings-desktop.png", before: "preview/before/01-settings-desktop.png" });
    const cmds = f.log.map((l) => l.cmd.join(" "));
    expect(cmds.some((c) => c.includes("worktree add --detach /workspace/.quine/preview-base refs/remotes/origin/HEAD"))).toBe(true);
    expect(cmds.filter((c) => c.includes("worktree remove --force")).length).toBeGreaterThanOrEqual(2);
  });

  it("Vorher nicht verfügbar ⇒ nur Hinweis, Nachher-Bilder bleiben", async () => {
    const f = fakeWorkspace({ worktreeFails: true });
    const notices: string[] = [];
    const r = await runPreview(base(f, { settings: { ...settings, baseline: true }, notice: (t: string) => notices.push(t) }));
    expect(r.manifest.status).toBe("ok");
    expect(r.manifest.baseline).toBe("unavailable");
    expect(notices).toEqual(["Vorher nicht verfügbar: Worktree von main nicht anlegbar"]);
    expect(r.files).toHaveLength(4);
  });

  it("Abbruch von außen ⇒ keine Bilder, Server beendet", async () => {
    const f = fakeWorkspace({ upAfter: Number.POSITIVE_INFINITY });
    const ac = new AbortController();
    ac.abort();
    const r = await runPreview(base(f, { signal: ac.signal }));
    expect(r.files).toEqual([]);
    expect(f.killed).toContain("server");
  });

  it("Test-Konto geht nur an den Browser, nie an den Server", async () => {
    const f = fakeWorkspace();
    await runPreview(base(f, { login: { user: "tester", password: "pw-12345678" } }));
    const server = f.log.find((l) => l.cmd[0] === "bash" && l.env);
    expect(JSON.stringify(server)).not.toContain("pw-12345678");
    const shooter = f.log.find((l) => l.cmd[0] === "node" && l.cmd[1] === "-" && l.env);
    expect(shooter?.env?.QUINE_PREVIEW_JOB).toContain("pw-12345678");
    expect(JSON.stringify(f.log.map((l) => l.cmd))).not.toContain("pw-12345678");
  });

  it("ohne Klon, ohne Befehl oder ohne Routen: nichts gestartet", async () => {
    const f = fakeWorkspace();
    const noHost = await runPreview(base(f, { ws: { ...f.ws, hostPath: undefined } }));
    expect(noHost.files).toEqual([]);
    const noCmd = await runPreview(base(f, { settings: { ...settings, command: "" } }));
    expect(noCmd.manifest.status).toBe("failed");
    const noRoutes = await runPreview(base(f, { routes: [] }));
    expect(noRoutes.files).toEqual([]);
    expect(f.log.filter((l) => l.env)).toEqual([]);
  });
});

describe("readCloneFile", () => {
  it("liest reguläre Dateien, keine Symlinks, nichts außerhalb", async () => {
    const root = mkdtempSync(join(tmpdir(), "quine-preview-rc-"));
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, "a", "x.png"), PNG);
    symlinkSync("/etc/passwd", join(root, "a", "link.png"));
    symlinkSync("/etc", join(root, "dir"));
    expect(await readCloneFile(root, "a/x.png")).toEqual(PNG);
    expect(await readCloneFile(root, "a/link.png")).toBeUndefined();
    expect(await readCloneFile(root, "dir/passwd")).toBeUndefined();
    expect(await readCloneFile(root, "../x")).toBeUndefined();
    expect(await readCloneFile(root, "a/x.png", 3)).toBeUndefined();
  });
});

describe("collectArtifacts mit Vorschau-Bildern", () => {
  it("Bilder zählen zuerst (Vorrang vor Berichten), auch ohne Muster; Bild mit Secret wird ausgelassen", async () => {
    const { collectArtifacts } = await import("../src/artifacts.js");
    const dir = mkdtempSync(join(tmpdir(), "quine-preview-ca-"));
    mkdirSync(join(dir, "report"));
    writeFileSync(join(dir, "report", "a.txt"), "bericht");
    const extra = [
      { path: "preview/after/01-a-desktop.png", data: PNG },
      { path: "preview/after/02-b-desktop.png", data: Buffer.concat([PNG, Buffer.from("token-geheim-12345")]) },
    ];
    const only = await collectArtifacts({ dir, globs: [], extraFiles: extra, maxBytes: 1_000_000, maxFiles: 10, secrets: [{ name: "T", values: ["token-geheim-12345"] }] });
    expect(only.files).toBe(1);
    expect(only.omittedBySecret).toEqual([{ path: "preview/after/02-b-desktop.png", secret: "T" }]);
    // Grenze: nur eine Datei erlaubt ⇒ das Bild gewinnt, der Bericht fällt weg
    const limited = await collectArtifacts({ dir, globs: ["report/**"], extraFiles: [extra[0] as (typeof extra)[0]], maxBytes: 1_000_000, maxFiles: 1 });
    expect(limited.files).toBe(1);
    expect(limited.omittedByLimit).toBe(1);
    expect(limited.zip?.includes(Buffer.from("preview/after/01-a-desktop.png"))).toBe(true);
  });
});
