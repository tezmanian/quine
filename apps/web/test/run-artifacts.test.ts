import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { ArtifactFileList, RunArtifacts } from "@/components/run-artifacts";
import { RunDownloads } from "@/components/run-downloads";
import { artifactBaseName, artifactFileHref, artifactsZipName, isActiveContent } from "@/lib/artifacts";
import { validateGlobLines, parseInput, type SettingField } from "@/lib/settings-form";
import { GET as listGET } from "@/app/api/runs/[id]/artifacts/route";
import { GET as fileGET } from "@/app/api/runs/[id]/artifacts/file/route";
import { GET as zipGET } from "@/app/api/runs/[id]/artifacts.zip/route";
import { tDe, tEn } from "./helpers/i18n";

const render = (el: ReactElement, locale: "de" | "en" = "de"): string => renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: getCatalog(locale), timeZone: "UTC", children: el }));
const FILES = [
  { path: "report/index.html", bytes: 2048 },
  { path: "shots/a.svg", bytes: 10 },
  { path: "coverage/lcov.info", bytes: 5 },
];

describe("Hilfen", () => {
  it("Namen, Links und aktive Inhalte", () => {
    expect(artifactsZipName("t1", "r/2")).toBe("quine-t1-r_2-artifacts.zip");
    expect(artifactBaseName("a/b/c.png")).toBe("c.png");
    expect(artifactFileHref("r 1", "a/b c.html")).toBe("/api/runs/r%201/artifacts/file?path=a%2Fb%20c.html");
    for (const p of ["a.html", "A.HTM", "x.svg", "y.xml", "z.js", "q.xhtml"]) expect(isActiveContent(p), p).toBe(true);
    for (const p of ["a.png", "b.json", "lcov.info", "trace.zip", "html"]) expect(isActiveContent(p), p).toBe(false);
  });
});

describe("ArtifactFileList", () => {
  it("jede Datei ein Download-Link; HTML und SVG tragen „nur Download“; nie target, iframe oder eingebettetes HTML", () => {
    const html = render(createElement(ArtifactFileList, { runId: "r1", files: FILES }));
    expect(html).toContain('href="/api/runs/r1/artifacts/file?path=report%2Findex.html"');
    expect(html).toContain('download="index.html"');
    expect(html).toContain('download="a.svg"');
    expect(html).toContain("2 kB");
    expect((html.match(/data-testid="artifact-download-only"/g) ?? []).length).toBe(2);
    expect(html).toContain("nur Download");
    expect(html).not.toMatch(/target=|<iframe|<embed|<object|<img|srcDoc|srcdoc|dangerouslySetInnerHTML/i);
    expect(render(createElement(ArtifactFileList, { runId: "r1", files: FILES }), "en")).toContain("download only");
  });

  it("Dateinamen mit HTML-Zeichen werden nur als Text ausgegeben", () => {
    const html = render(createElement(ArtifactFileList, { runId: "r1", files: [{ path: '<script>alert(1)</script>.html', bytes: 1 }] }));
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("RunArtifacts", () => {
  it("mit Artefakten: Zusammenfassung und ZIP-Link mit download", () => {
    const html = render(createElement(RunArtifacts, { taskId: "t1", run: { id: "r1", artifacts: { files: 3, bytes: 2063 } } }));
    expect(html).toContain('data-testid="run-artifacts-r1"');
    expect(html).toContain("Artefakte");
    expect(html).toContain("3 Dateien");
    expect(html).toContain('href="/api/runs/r1/artifacts.zip"');
    expect(html).toContain('download="quine-t1-r1-artifacts.zip"');
    expect(html).toContain("Alle als ZIP herunterladen");
    expect(html).not.toMatch(/target=|<iframe/i);
  });

  it("gelöscht (Aufbewahrung): Hinweis statt Links; sonst nichts", () => {
    const deleted = render(createElement(RunArtifacts, { taskId: "t1", run: { id: "r1", artifacts: null, artifactsDeleted: true } }));
    expect(deleted).toContain("Artefakte gelöscht (Aufbewahrung)");
    expect(deleted).not.toContain("artifacts.zip");
    expect(render(createElement(RunArtifacts, { taskId: "t1", run: { id: "r1", artifacts: null } }))).toBe("");
  });
});

describe("RunDownloads: Artefakte", () => {
  it("kurzer ZIP-Link, wenn es Artefakte gibt; Hinweis, wenn gelöscht; sonst nichts", () => {
    const base = { id: "r1", status: "succeeded" as const, patch: null };
    const some = render(createElement(RunDownloads, { taskId: "t1", run: { ...base, artifacts: { files: 1, bytes: 1 } } }));
    expect(some).toContain('href="/api/runs/r1/artifacts.zip"');
    expect(some).toContain('download="quine-t1-r1-artifacts.zip"');
    const gone = render(createElement(RunDownloads, { taskId: "t1", run: { ...base, artifactsDeleted: true } }));
    expect(gone).toContain("Artefakte gelöscht");
    expect(gone).not.toContain("artifacts.zip");
    expect(render(createElement(RunDownloads, { taskId: "t1", run: base }))).not.toContain("artifacts");
  });
});

describe("Einstellung artifacts.paths im Formular", () => {
  const field: SettingField = { key: "artifacts.paths", label: "Artefakte", description: "", perProject: true, global: false, type: "string", maxLength: 2000, format: "glob-list", multiline: true };
  it("gültige Zeilenliste wird unverändert gesendet, leer = zurücksetzen", () => {
    expect(parseInput(field, "a/**\r\nb/*.png", tDe)).toEqual({ ok: true, value: "a/**\nb/*.png" });
    expect(parseInput(field, "  ", tDe)).toEqual({ ok: true, value: null });
  });
  it.each(["../x", "/abs", ".git/**", "a b", "a\\b", "a**b", "a/", Array.from({ length: 21 }, (_, i) => `d${i}`).join("\n")])("lehnt %j ab (de und en)", (value) => {
    for (const t of [tDe, tEn]) expect(parseInput(field, value, t).ok, value).toBe(false);
    expect(validateGlobLines(value, tDe)).not.toBeNull();
  });
  it("Meldung nennt die Zeile", () => {
    expect(validateGlobLines("ok/**\n../x", tDe)).toContain("Zeile 2");
    expect(validateGlobLines("ok/**\n../x", tEn)).toContain("Line 2");
  });
});

// ---- Routen ----------------------------------------------------------------------------------------

const TOKEN = "ui-token-geheim-123456";
const calls: { url: string; init: RequestInit }[] = [];
function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): void {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (path?: string) => ({ nextUrl: new URL(`http://web.test/x${path === undefined ? "" : `?path=${encodeURIComponent(path)}`}`) }) as never;

beforeEach(() => {
  calls.length = 0;
  process.env["QUINE_SERVER_URL"] = "http://server.test:3001";
  process.env["QUINE_UI_TOKEN"] = TOKEN;
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["QUINE_SERVER_URL"];
  delete process.env["QUINE_UI_TOKEN"];
});

describe("GET /api/runs/[id]/artifacts/file (Web-Route)", () => {
  it("erzwingt attachment, octet-stream, nosniff und sandbox – auch wenn der Server HTML inline liefern wollte", async () => {
    mockFetch(() => new Response("<script>alert(1)</script>", { headers: { "content-type": "text/html", "content-disposition": "inline", "content-length": "25", "set-cookie": "x=1", "content-security-policy": "default-src *" } }));
    const res = await fileGET(req("report/index.html"), ctx("r/1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe("attachment");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-length")).toBe("25");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toBe("<script>alert(1)</script>");
    expect(calls[0]?.url).toBe("http://server.test:3001/api/runs/r%2F1/artifacts/file?path=report%2Findex.html");
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify([...res.headers.entries()])).not.toContain(TOKEN);
  });

  it("übernimmt den Dateinamen des Servers nur bei attachment", async () => {
    mockFetch(() => new Response("x", { headers: { "content-disposition": 'attachment; filename="a.html"' } }));
    expect((await fileGET(req("a.html"), ctx("r1"))).headers.get("content-disposition")).toBe('attachment; filename="a.html"');
  });

  it("der Pfad wird codiert weitergereicht (auch ../ – geprüft wird auf dem Server)", async () => {
    mockFetch(() => new Response(JSON.stringify({ error: { code: "invalid_artifact_path", message: "Ungültiger Pfad" } }), { status: 400, headers: { "content-type": "application/json" } }));
    const res = await fileGET(req("../../x?y=1&z"), ctx("r1"));
    expect(res.status).toBe(400);
    expect(calls[0]?.url).toBe("http://server.test:3001/api/runs/r1/artifacts/file?path=..%2F..%2Fx%3Fy%3D1%26z");
    expect(res.headers.get("content-type")).not.toContain("html");
  });

  it("404 und nicht erreichbarer Server: Fehlerstatus, kein Token im Text", async () => {
    mockFetch(() => new Response(JSON.stringify({ error: { code: "not_found", message: "Artefakt nicht gefunden" } }), { status: 404 }));
    expect((await fileGET(req("a"), ctx("r1"))).status).toBe(404);
    vi.stubGlobal("fetch", async () => {
      throw new Error(`connect ECONNREFUSED ${TOKEN}`);
    });
    const res = await fileGET(req("a"), ctx("r1"));
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(TOKEN);
  });
});

describe("GET /api/runs/[id]/artifacts.zip und /artifacts (Web-Routen)", () => {
  it("ZIP: application/zip, attachment, nosniff, sandbox", async () => {
    mockFetch(() => new Response("PK", { headers: { "content-disposition": 'attachment; filename="quine-t-r-artifacts.zip"', "content-type": "application/zip" } }));
    const res = await zipGET(undefined as never, ctx("r1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="quine-t-r-artifacts.zip"');
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(calls[0]?.url).toBe("http://server.test:3001/api/runs/r1/artifacts.zip");
    mockFetch(() => new Response("{}", { status: 404 }));
    expect((await zipGET(undefined as never, ctx("r1"))).status).toBe(404);
  });

  it("Liste: JSON durchgereicht, Fehlerstatus bleibt", async () => {
    mockFetch(() => new Response(JSON.stringify({ files: [{ path: "a", bytes: 1 }], totalBytes: 1, createdAt: "2026-12-12T00:00:00.000Z" }), { headers: { "content-type": "application/json" } }));
    const res = await listGET(undefined as never, ctx("r1"));
    expect(res.status).toBe(200);
    expect((await res.json()) as { totalBytes: number }).toMatchObject({ totalBytes: 1 });
    expect(res.headers.get("cache-control")).toBe("no-store");
    mockFetch(() => new Response(JSON.stringify({ error: { code: "not_found", message: "weg" } }), { status: 404 }));
    expect((await listGET(undefined as never, ctx("r1"))).status).toBe(404);
  });
});
