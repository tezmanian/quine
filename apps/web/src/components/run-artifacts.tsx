"use client";

import { useState } from "react";
import { useFormat, useT } from "@/i18n/provider";
import { artifactBaseName, artifactFileHref, artifactsZipName, isActiveContent } from "@/lib/artifacts";
import { formatBytes } from "@/lib/patch";
import type { ArtifactListing, RunView } from "@/lib/types";

/**
 * Liste der Dateien eines Laufs mit Download je Datei. Artefakte stammen aus dem Klon des Agents: HTML und SVG werden **nie**
 * dargestellt, geöffnet oder eingebettet (kein `target`, kein iframe, kein `dangerouslySetInnerHTML`); jeder Link ist ein Download.
 */
export function ArtifactFileList({ runId, files }: { runId: string; files: ArtifactListing["files"] }) {
  const t = useT();
  const format = useFormat();
  return (
    <ul className="space-y-0.5" data-testid="artifact-files">
      {files.map((f) => (
        <li key={f.path} className="break-all">
          <a href={artifactFileHref(runId, f.path)} download={artifactBaseName(f.path)} className="underline" data-testid="artifact-file">
            {f.path}
          </a>{" "}
          <span className="text-muted-foreground">({formatBytes(f.bytes, format)})</span>
          {isActiveContent(f.path) && (
            <span className="ml-1 text-xs text-amber-800" data-testid="artifact-download-only">
              {t("ga.artifacts.downloadOnly")}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Artefakte eines Laufs (Berichte, Screenshots, Coverage): ZIP-Link, Dateiliste (wird erst beim Aufklappen geladen), Hinweis „gelöscht“. */
export function RunArtifacts({ taskId, run }: { taskId: string; run: Pick<RunView, "id" | "artifacts" | "artifactsDeleted"> }) {
  const t = useT();
  const format = useFormat();
  const [state, setState] = useState<{ files: ArtifactListing["files"] } | "loading" | "error" | undefined>();
  if (!run.artifacts) {
    return run.artifactsDeleted ? (
      <p className="text-sm text-muted-foreground" data-testid="artifacts-deleted">
        {t("ga.artifacts.deleted")}
      </p>
    ) : null;
  }
  const id = encodeURIComponent(run.id);
  const load = async (): Promise<void> => {
    if (state !== undefined && state !== "error") return;
    setState("loading");
    try {
      const res = await fetch(`/api/runs/${id}/artifacts`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const listing = (await res.json()) as ArtifactListing;
      setState({ files: listing.files });
    } catch {
      setState("error");
    }
  };
  return (
    <details className="space-y-2 rounded-md border p-3 text-sm" data-testid={`run-artifacts-${run.id}`} onToggle={(e) => (e.currentTarget.open ? void load() : undefined)}>
      <summary className="cursor-pointer font-medium">
        {t("ga.artifacts.title")}{" "}
        <span className="font-normal text-muted-foreground">{t("ga.artifacts.summary", { count: run.artifacts.files, size: formatBytes(run.artifacts.bytes, format) })}</span>
      </summary>
      <p>
        <a href={`/api/runs/${id}/artifacts.zip`} download={artifactsZipName(taskId, run.id)} className="underline" data-testid="artifacts-zip">
          {t("ga.artifacts.zip")}
        </a>
      </p>
      {state === "loading" && <p className="text-muted-foreground">{t("ga.artifacts.loading")}</p>}
      {state === "error" && (
        <p className="text-destructive" role="alert">
          {t("ga.artifacts.loadFailed")}
        </p>
      )}
      {typeof state === "object" && <ArtifactFileList runId={run.id} files={state.files} />}
    </details>
  );
}
