"use client";

import { useEffect, useState } from "react";
import { useT } from "@/i18n/provider";
import { previewImageHref, routesOf, type PreviewData } from "@/lib/preview";
import type { RunView } from "@/lib/types";

/**
 * Galerie der Vorschau-Bilder eines Laufs: je Route Desktop und schmal, bei vorhandenem Vergleich vorher/nachher nebeneinander.
 * Die Bilder sind PNG, die der Server geprüft hat; Texte aus dem Manifest werden nur als Text ausgegeben.
 */
export function PreviewGalleryView({ runId, data }: { runId: string; data: PreviewData }) {
  const t = useT();
  const routes = routesOf(data.manifest, data.files);
  const shots = routes.flatMap((r) => r.shots);
  const ok = shots.filter((s) => s.state === "ok").length;
  const notices = (Array.isArray(data.manifest.notices) ? data.manifest.notices : []).filter((n): n is string => typeof n === "string").slice(0, 5);
  return (
    <details className="space-y-3 rounded-md border p-3 text-sm" data-testid={`preview-gallery-${runId}`} open>
      <summary className="cursor-pointer font-medium">
        {t("preview.title")} <span className="font-normal text-muted-foreground">{t("preview.summary", { count: routes.length })}</span>
      </summary>
      {routes.length === 0 || shots.length === 0 ? (
        <p className="text-muted-foreground" data-testid="preview-empty">
          {t("preview.empty")}
        </p>
      ) : ok === 0 ? (
        <p className="text-destructive" role="alert" data-testid="preview-failed-all">
          {t("preview.failedAll")}
        </p>
      ) : ok < shots.length ? (
        <p className="text-amber-800" data-testid="preview-partial">
          {t("preview.partial")}
        </p>
      ) : null}
      {data.manifest.baseline === "unavailable" && (
        <p className="text-muted-foreground" data-testid="preview-baseline-unavailable">
          {t("preview.baselineUnavailable")}
        </p>
      )}
      {routes.map((r) => (
        <section key={r.route} className="space-y-2" data-testid="preview-route">
          <h4 className="break-all font-mono text-xs">{r.route}</h4>
          <div className="flex flex-wrap gap-4">
            {r.shots.map((s) => {
              const viewport = t(s.viewport === "narrow" ? "preview.narrow" : "preview.desktop");
              return (
                <figure key={s.viewport} className="space-y-1" data-testid={`preview-shot-${s.viewport}`}>
                  <figcaption className="text-xs text-muted-foreground">
                    {viewport}
                    {s.width > 0 ? ` (${s.width} px)` : ""}
                  </figcaption>
                  {s.state === "ok" && s.after ? (
                    <div className="flex flex-wrap gap-2">
                      {s.before && (
                        <div data-testid="preview-before">
                          <p className="text-xs">{t("preview.before")}</p>
                          <a href={previewImageHref(runId, s.before)} target="_blank" rel="noreferrer">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={previewImageHref(runId, s.before)} alt={t("preview.alt", { route: r.route, viewport, side: t("preview.before") })} loading="lazy" className="max-h-96 w-auto max-w-full rounded border" />
                          </a>
                        </div>
                      )}
                      <div data-testid="preview-after">
                        {s.before && <p className="text-xs">{t("preview.after")}</p>}
                        <a href={previewImageHref(runId, s.after)} target="_blank" rel="noreferrer">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={previewImageHref(runId, s.after)} alt={t("preview.alt", { route: r.route, viewport, side: t("preview.after") })} loading="lazy" className="max-h-96 w-auto max-w-full rounded border" />
                        </a>
                      </div>
                    </div>
                  ) : (
                    <p className="text-destructive" data-testid="preview-shot-failed">
                      {s.note ? t("preview.failed", { note: s.note }) : t("preview.failedNoNote")}
                    </p>
                  )}
                </figure>
              );
            })}
          </div>
        </section>
      ))}
      {notices.length > 0 && (
        <div data-testid="preview-notices">
          <p className="font-medium">{t("preview.notices")}</p>
          <ul className="list-disc pl-5">
            {notices.map((n, i) => (
              <li key={i} className="break-words">
                {n}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t("preview.disclaimer")}</p>
    </details>
  );
}

/** Lädt die Vorschau eines Laufs; ohne Vorschau (404) erscheint nichts, außer der Lauf zeigt „Artefakte gelöscht“. */
export function PreviewGallery({ run }: { run: Pick<RunView, "id" | "artifacts" | "artifactsDeleted"> }) {
  const t = useT();
  const [state, setState] = useState<PreviewData | "loading" | "none" | "error">("loading");
  const hasFiles = run.artifacts !== undefined && run.artifacts !== null;
  useEffect(() => {
    if (!hasFiles) return;
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/api/runs/${encodeURIComponent(run.id)}/preview`, { cache: "no-store" });
        if (res.status === 404) return alive && setState("none");
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as PreviewData;
        if (alive) setState(data);
      } catch {
        if (alive) setState("error");
      }
    })();
    return () => {
      alive = false;
    };
  }, [run.id, hasFiles]);
  if (!hasFiles) return null; // gelöscht: die Karte der Artefakte zeigt den Hinweis; die Vorschau gehört zu ihnen
  if (state === "loading") return <p className="text-sm text-muted-foreground">{t("preview.loading")}</p>;
  if (state === "none") return null;
  if (state === "error")
    return (
      <p className="text-sm text-destructive" role="alert">
        {t("preview.loadFailed")}
      </p>
    );
  return <PreviewGalleryView runId={run.id} data={state} />;
}

/** Hinweis für Läufe, deren Artefakte (und damit die Vorschau) gelöscht wurden */
export function PreviewDeleted({ run }: { run: Pick<RunView, "artifacts" | "artifactsDeleted"> }) {
  const t = useT();
  if (run.artifacts || !run.artifactsDeleted) return null;
  return (
    <p className="text-sm text-muted-foreground" data-testid="preview-deleted">
      {t("preview.deleted")}
    </p>
  );
}
