import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { PreviewDeleted, PreviewGalleryView } from "@/components/preview-gallery";
import { isPreviewImagePath, previewImageHref, routesOf, type PreviewData } from "@/lib/preview";
import { GET as imageGET } from "@/app/api/runs/[id]/preview/image/route";
import { GET as listGET } from "@/app/api/runs/[id]/preview/route";

const render = (el: ReactElement, locale: "de" | "en" = "de"): string => renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: getCatalog(locale), timeZone: "UTC", children: el }));
const files = ["after/01-settings-desktop", "after/01-settings-narrow", "before/01-settings-desktop"].map((p) => ({ path: `preview/${p}.png`, bytes: 10 }));
const data = (extra: Partial<PreviewData["manifest"]> = {}): PreviewData => ({
  files,
  manifest: {
    status: "ok",
    baseline: "ok",
    routes: [
      {
        route: "/settings",
        shots: [
          { viewport: "desktop", width: 1280, state: "ok", after: "preview/after/01-settings-desktop.png", before: "preview/before/01-settings-desktop.png" },
          { viewport: "narrow", width: 390, state: "ok", after: "preview/after/01-settings-narrow.png" },
        ],
      },
    ],
    notices: [],
    ...extra,
  },
});

describe("Hilfen", () => {
  it("Pfade und Links", () => {
    expect(isPreviewImagePath("preview/after/01-a-desktop.png")).toBe(true);
    for (const p of ["report/a.png", "preview/after/../x.png", "preview/after/a.svg", "preview/manifest.json", 3, undefined]) expect(isPreviewImagePath(p), String(p)).toBe(false);
    expect(previewImageHref("r 1", "preview/after/a.png")).toBe("/api/runs/r%201/preview/image?path=preview%2Fafter%2Fa.png");
  });
  it("Manifest: Bilder, die es nicht gibt oder keine PNG-Pfade sind, zählen als fehlgeschlagen", () => {
    const routes = routesOf({ routes: [{ route: "/a", shots: [{ viewport: "desktop", width: 1, state: "ok", after: "../../etc/passwd" }, { viewport: "narrow", width: 2, state: "ok", after: "preview/after/gibt-es-nicht.png" }] }, { route: "http://evil", shots: [] }] }, files);
    expect(routes).toHaveLength(1);
    expect(routes[0]?.shots.map((s) => s.state)).toEqual(["failed", "failed"]);
    expect(routesOf({ routes: "kaputt" as never }, [])).toEqual([]);
  });
});

describe("PreviewGalleryView", () => {
  it("vorher/nachher nebeneinander, Alternativtext, nur eigene Bild-Links", () => {
    const html = render(createElement(PreviewGalleryView, { runId: "r1", data: data() }));
    expect(html).toContain('data-testid="preview-before"');
    expect((html.match(/data-testid="preview-after"/g) ?? []).length).toBe(2);
    expect(html).toContain('src="/api/runs/r1/preview/image?path=preview%2Fbefore%2F01-settings-desktop.png"');
    expect(html).toContain('alt="Seite /settings, Desktop, Vorher (main)"');
    expect(html).toContain('alt="Seite /settings, Schmal, Nachher"');
    expect(html).toContain("Vorher (main)");
    expect(html).not.toMatch(/<iframe|srcDoc|dangerouslySetInnerHTML/i);
    expect(render(createElement(PreviewGalleryView, { runId: "r1", data: data() }), "en")).toContain('alt="Page /settings, Narrow, After"');
  });

  it("Fehlerzustand: keine Bilder ⇒ Hinweis; teilweise ⇒ Warnung; Vorher nicht verfügbar; Hinweise als Text", () => {
    const failed = render(createElement(PreviewGalleryView, { runId: "r1", data: { files: [], manifest: { status: "failed", routes: [{ route: "/a", shots: [{ viewport: "desktop", width: 1280, state: "failed", note: "<b>Timeout</b>" }] }], notices: ["<script>x</script>"] } } }));
    expect(failed).toContain('data-testid="preview-failed-all"');
    expect(failed).toContain("&lt;b&gt;Timeout&lt;/b&gt;");
    expect(failed).not.toContain("<script>");
    expect(failed).not.toContain("<img");
    const partial = render(createElement(PreviewGalleryView, { runId: "r1", data: data({ baseline: "unavailable", routes: [{ route: "/s", shots: [{ viewport: "desktop", width: 1, state: "failed" }, { viewport: "narrow", width: 2, state: "ok", after: "preview/after/01-settings-narrow.png" }] }] }) }));
    expect(partial).toContain('data-testid="preview-partial"');
    expect(partial).toContain('data-testid="preview-baseline-unavailable"');
  });

  it("Leerzustand", () => {
    const html = render(createElement(PreviewGalleryView, { runId: "r1", data: { files: [], manifest: { routes: [] } } }));
    expect(html).toContain('data-testid="preview-empty"');
  });

  it("gelöschte Aufbewahrung: Hinweis nur ohne Artefakte", () => {
    expect(render(createElement(PreviewDeleted, { run: { artifacts: null, artifactsDeleted: true } }))).toContain("preview-deleted");
    expect(render(createElement(PreviewDeleted, { run: { artifacts: { files: 1, bytes: 1 }, artifactsDeleted: true } }))).toBe("");
    expect(render(createElement(PreviewDeleted, { run: {} }))).toBe("");
  });
});

describe("Routen", () => {
  it("exportieren GET (dynamisch, nie zwischengespeichert)", () => {
    expect(typeof imageGET).toBe("function");
    expect(typeof listGET).toBe("function");
  });
});
