import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger, Project, Run, Task } from "@quine/plugin-sdk";
import { PreviewReports, previewCommentText, routesOf, type PreviewReportsDeps } from "../src/preview-comment.js";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("px")]);
const manifest = {
  version: 1,
  status: "ok",
  baseline: "ok",
  routes: [
    { route: "/settings", shots: [{ viewport: "desktop", state: "ok", after: "preview/after/01-settings-desktop.png" }, { viewport: "narrow", state: "ok" }] },
    { route: "http://evil.example/x", shots: [] },
    { route: "/a/../b", shots: [] },
  ],
  notices: ["Hinweis @alle <!-- x -->"],
};
const task = { id: "t1", title: "Titel", projectId: "p1" } as unknown as Task;
const project = { id: "p1", scmPlugin: "scm", repoUrl: "https://example/r" } as unknown as Project;
const run = (id: string, phase: Run["phase"] = "build"): Run => ({ id, taskId: "t1", phase }) as unknown as Run;

function make(options: { commentFails?: boolean; caps?: boolean; secret?: string; vault?: Record<string, Record<string, string>> } = {}) {
  const comments: { number: number; body: string }[] = [];
  const resolved: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "quine-pc-"));
  const previews: Record<string, { manifest: unknown; files: { path: string; bytes: number }[] } | null> = {
    r1: null,
    r2: { manifest, files: [{ path: "preview/after/01-settings-desktop.png", bytes: PNG.length }, { path: "preview/before/01-settings-desktop.png", bytes: PNG.length }] },
  };
  const deps: PreviewReportsDeps = {
    listRuns: async () => [run("r1"), run("r2"), run("r3", "review")],
    artifacts: { preview: async (id: string) => previews[id] ?? null, previewImage: async () => PNG },
    scm: { get: () => ({ scm: { comment: async (_u: string, number: number, body: string) => (options.commentFails ? Promise.reject(new Error("kaputt")) : void comments.push({ number, body })) } }) } as unknown as PreviewReportsDeps["scm"],
    webPublicUrl: "https://quine.example/",
    dataDir: dir,
    vault: { resolve: async (scope: string, names: readonly string[]) => { resolved.push(scope); return Object.fromEntries(names.flatMap((n) => (options.vault?.[scope]?.[n] ? [[n, options.vault[scope][n]]] : []))); } },
    loginSecretName: () => options.secret ?? "",
    agentCanSeeImages: () => options.caps ?? false,
    log,
  };
  return { reports: new PreviewReports(deps), comments, dir, resolved };
}

describe("PR-Kommentar", () => {
  it("Text: Link auf die Quine-Seite, nur gültige Routen, Fremdes entschärft, Marker kommt vom Aufrufer", () => {
    const text = previewCommentText({ task, runId: "r2", manifest, webPublicUrl: "https://quine.example/" });
    expect(text).toContain("https://quine.example/tasks/t1");
    expect(text).toContain("- `/settings`");
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("/a/../b");
    expect(text).not.toContain("<!--");
    expect(text).toContain("vorher/nachher");
    expect(routesOf(manifest)).toEqual(["/settings"]);
  });

  it("ein Kommentar mit Marker je Lauf; zweiter Aufruf für denselben Lauf ändert nichts; Zustand überlebt einen Neustart", async () => {
    const m = make();
    await m.reports.comment(task, project, "r2", { number: 7 } as never);
    await m.reports.comment(task, project, "r2", { number: 7 } as never);
    expect(m.comments).toHaveLength(1);
    expect(m.comments[0]?.number).toBe(7);
    expect(m.comments[0]?.body).toMatch(/<!-- quine:preview task=t1 -->$/);
    expect(JSON.parse(readFileSync(join(m.dir, "preview-comments.json"), "utf8"))).toEqual({ t1: "r2" });
  });

  it("Fehler beim Kommentieren bricht nichts ab (kein Wurf)", async () => {
    const m = make({ commentFails: true });
    await expect(m.reports.comment(task, project, "r2", { number: 7 } as never)).resolves.toBeUndefined();
    expect(m.comments).toHaveLength(0);
  });

  it("ohne Vorschau im Lauf: kein Kommentar", async () => {
    const m = make();
    await m.reports.comment(task, project, "r1", { number: 7 } as never);
    expect(m.comments).toHaveLength(0);
  });
});

describe("Review-Agent", () => {
  it("Bilder nur mit Fähigkeit images", async () => {
    expect(await make({ caps: true }).reports.reviewInfo("t1", "claude-code")).toEqual({ routes: ["/settings"], images: 1, imagesAllowed: true });
    expect(await make({ caps: false }).reports.reviewInfo("t1", "other")).toEqual({ routes: ["/settings"], images: 1, imagesAllowed: false });
  });
  it("gibt nur Nachher-Bilder ab", async () => {
    const out = await make({ caps: true }).reports.reviewImages("t1");
    expect(out.files.map((f) => f.path)).toEqual(["preview/after/01-settings-desktop.png"]);
    expect(Buffer.from(out.files[0]?.base64 ?? "", "base64").equals(PNG)).toBe(true);
  });
});

describe("Test-Konto", () => {
  it("nur PREVIEW_*-Einträge im Projekt-Scope; ohne Name oder Eintrag nichts", async () => {
    expect(await make({ secret: "PREVIEW_ACC", vault: { p1: { PREVIEW_ACC: "u:pw" }, global: { PREVIEW_ACC: "g:pw" } } }).reports.login("p1")).toBe("u:pw");
    expect(await make({ secret: "PREVIEW_ACC", vault: { global: { PREVIEW_ACC: "g:pw" } } }).reports.login("p1")).toBeUndefined();
    expect(await make({ secret: "", vault: { p1: { PREVIEW_ACC: "u:pw" } } }).reports.login("p1")).toBeUndefined();
    expect(await make({ secret: "PREVIEW_NOPE", vault: {} }).reports.login("p1")).toBeUndefined();
    expect(await make({ secret: "PREVIEW_bad name", vault: {} }).reports.login("p1")).toBeUndefined();
  });
  it("Name ohne Präfix: undefined, der Tresor wird nicht gefragt", async () => {
    const m = make({ secret: "GIT_TOKEN", vault: { p1: { GIT_TOKEN: "x:y" } } });
    expect(await m.reports.login("p1")).toBeUndefined();
    expect(m.resolved).toEqual([]);
  });
});
