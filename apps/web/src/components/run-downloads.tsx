"use client";

import { useT } from "@/i18n/provider";
import { artifactsZipName } from "@/lib/artifacts";
import { logFileName } from "@/lib/run-log";
import { patchFileName, showsPatch } from "@/lib/patch";
import type { RunView } from "@/lib/types";


/** Download-Links direkt beim Lauf: Log (immer) und Patch (bei gescheiterten Läufen mit Patch). */
export function RunDownloads({ taskId, run }: { taskId: string; run: Pick<RunView, "id" | "status" | "patch" | "patchDeleted"> & Partial<Pick<RunView, "artifacts" | "artifactsDeleted">> }) {
  const t = useT();
  const id = encodeURIComponent(run.id);
  return (
    <span className="inline-flex flex-wrap gap-3 text-sm" data-testid={`run-downloads-${run.id}`}>
      <a href={`/api/runs/${id}/log`} className="underline" download={logFileName(taskId, run.id)} data-testid="log-download">
        {t("ga.log.download")}
      </a>
      {showsPatch(run) && (
        <a href={`/api/runs/${id}/patch`} className="underline" download={patchFileName(taskId, run.id)} data-testid="patch-download-short">
          {t("ga.patch.downloadShort")}
        </a>
      )}
      {run.artifacts && (
        <a href={`/api/runs/${id}/artifacts.zip`} className="underline" download={artifactsZipName(taskId, run.id)} data-testid="artifacts-download-short">
          {t("ga.artifacts.downloadShort")}
        </a>
      )}
      {run.artifactsDeleted === true && !run.artifacts && (
        <span className="text-muted-foreground" data-testid="artifacts-deleted-short">
          {t("ga.artifacts.deleted")}
        </span>
      )}
      {run.patchDeleted === true && !run.patch && (
        <span className="text-muted-foreground" data-testid="patch-deleted">
          {t("ga.patch.deleted")}
        </span>
      )}
    </span>
  );
}
