"use client";

import { useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/input";
import { useI18n } from "@/i18n/provider";
import type { TFunction } from "@/i18n/translate";
import {
  MAX_UPLOAD_BYTES,
  classifyWarnings,
  defaultDecisions,
  formatBytes,
  projectChoiceLabel,
  projectOptions,
  reportLines,
  setProjectChoice,
  setUserChoice,
  skillAdoptable,
  skippedKindLabel,
  stateLabel,
  summarize,
  summaryText,
  toImportDecisions,
  tooLargeMessage,
  transferErrorMessage,
  userChoiceLabel,
  userOptions,
  type DecisionState,
  type UserChoice,
} from "@/lib/transfer";
import type { ImportPreview, ImportReport, ProjectDecision, TransferState } from "@/lib/types";

type Phase = "idle" | "uploading" | "preview" | "importing" | "done";

async function readError(res: Response, t: TFunction): Promise<string> {
  let code: string | undefined;
  let message: string | undefined;
  try {
    const e = ((await res.json()) as { error?: { code?: string; message?: string } | string }).error;
    if (typeof e === "string") message = e;
    else {
      code = e?.code;
      message = e?.message;
    }
  } catch {
    // keine JSON-Antwort
  }
  return transferErrorMessage(t, res.status, code, message);
}

const StateCell = ({ state, t }: { state: TransferState; t: TFunction }) => {
  const label = stateLabel(state, t);
  return (
    <span data-testid="state">
      <span aria-hidden="true">{label.symbol} </span>
      {label.text}
    </span>
  );
};

/** Import: Datei wählen → Vorschau mit Entscheidung je Eintrag → Importieren → Bericht. Alles läuft über `/api/transfer/*`. */
export function TransferImport() {
  const i18n = useI18n();
  const { t, format } = i18n;
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<ImportPreview>();
  const [decisions, setDecisions] = useState<DecisionState>();
  const [report, setReport] = useState<ImportReport>();
  const busy = useRef(false);
  const input = useRef<HTMLInputElement>(null);

  const reset = (): void => {
    setPreview(undefined);
    setDecisions(undefined);
    setReport(undefined);
    setError(undefined);
    setPhase("idle");
    if (input.current) input.current.value = "";
  };

  async function onFile(file: File | undefined): Promise<void> {
    if (!file || busy.current) return;
    setError(undefined);
    setPreview(undefined);
    setReport(undefined);
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(tooLargeMessage(i18n, file.size));
      setPhase("idle");
      return;
    }
    busy.current = true;
    setPhase("uploading");
    try {
      // Die Datei geht als Strom (kein Einlesen in den Speicher) an den Route Handler
      const res = await fetch("/api/transfer/preview", { method: "POST", headers: { "content-type": "application/gzip" }, body: file });
      if (!res.ok) {
        setError(await readError(res, t));
        setPhase("idle");
        return;
      }
      const p = (await res.json()) as ImportPreview;
      setPreview(p);
      setDecisions(defaultDecisions(p));
      setPhase("preview");
    } catch {
      setError(t("transfer.error.uploadFailed"));
      setPhase("idle");
    } finally {
      busy.current = false;
    }
  }

  async function onImport(): Promise<void> {
    if (!preview || !decisions || busy.current) return;
    busy.current = true;
    setError(undefined);
    setPhase("importing");
    try {
      const res = await fetch("/api/transfer/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ importId: preview.importId, decisions: toImportDecisions(preview, decisions) }),
      });
      if (!res.ok) {
        const message = await readError(res, t);
        setError(message);
        // Abgelaufene Datei: neu hochladen; sonst bleibt die Vorschau für einen neuen Versuch stehen
        if (res.status === 404) {
          setPreview(undefined);
          setDecisions(undefined);
          setPhase("idle");
        } else setPhase("preview");
        return;
      }
      setReport((await res.json()) as ImportReport);
      setPhase("done");
    } catch {
      setError(t("transfer.error.importNoAnswer"));
      setPhase("preview");
    } finally {
      busy.current = false;
    }
  }

  const working = phase === "uploading" || phase === "importing";
  const summary = preview && decisions ? summarize(preview, decisions) : undefined;
  const warnings = classifyWarnings(preview?.warnings ?? [], t);

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <label htmlFor="import-file" className="text-sm font-medium">
          {t("transfer.import.fileLabel")}
        </label>
        <input
          id="import-file"
          ref={input}
          type="file"
          accept=".gz,application/gzip"
          disabled={working}
          onChange={(e) => void onFile(e.target.files?.[0])}
          className="block text-sm"
          data-testid="import-file"
        />
      </div>

      <div aria-live="polite" data-testid="import-status" className="text-sm">
        {phase === "uploading" && <p>{t("transfer.import.uploading")}</p>}
        {phase === "importing" && <p>{t("transfer.import.importing")}</p>}
      </div>

      {error !== undefined && (
        <Alert variant="destructive" data-testid="import-error">
          <span aria-hidden="true">✖ </span>
          {error}
        </Alert>
      )}

      {preview && decisions && (phase === "preview" || phase === "importing") && (
        <div className="space-y-4" data-testid="import-preview">
          <p className="text-sm text-muted-foreground">
            {t("transfer.import.fileInfo", {
              at: format.dateTime(preview.file.exportedAt),
              version: preview.file.quineVersion,
              size: formatBytes(preview.file.packedBytes, format),
              included: preview.file.included.join(", ") || "–",
              until: format.time(preview.expiresAt),
            })}
          </p>

          {warnings.length > 0 && (
            <div role="alert" className="space-y-2 rounded-lg border-2 border-amber-500 bg-amber-50 p-4 text-amber-950" data-testid="import-warnings">
              <p className="font-semibold">
                <span aria-hidden="true">⚠ </span>{t("transfer.import.warningsHeading", { count: warnings.length })}
              </p>
              <ul className="space-y-1">
                {warnings.map((w, i) => (
                  <li key={i} data-testid={`warning-${w.kind}`}>
                    <span aria-hidden="true">{w.symbol} </span>
                    <strong>{w.title}:</strong> {w.text}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <table className="w-full text-left text-sm" data-testid="import-table">
            <caption className="sr-only">{t("transfer.import.tableCaption")}</caption>
            <thead>
              <tr className="border-b text-muted-foreground">
                <th scope="col" className="py-2 pr-3 font-medium">{t("transfer.import.colEntry")}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t("transfer.import.colState")}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t("transfer.import.colContent")}</th>
                <th scope="col" className="py-2 font-medium">{t("transfer.import.colDecision")}</th>
              </tr>
            </thead>
            <tbody>
              {preview.projects.map((p) => (
                <tr key={`p-${p.id}`} className="border-b align-top" data-testid={`row-project-${p.name}`}>
                  <th scope="row" className="py-2 pr-3 font-medium">
                    {t("transfer.import.project", { name: p.name })}
                    <span className="block text-xs font-normal text-muted-foreground">{p.repoUrl}</span>
                  </th>
                  <td className="py-2 pr-3">
                    <StateCell state={p.state} t={t} />
                  </td>
                  <td className="py-2 pr-3 text-xs">
                    {t("transfer.import.counts", { tasks: p.tasks, newTasks: p.newTasks, plans: p.plans, runs: p.runs, eventLines: p.eventLines, patches: p.patches, settings: p.settings })}
                    {p.missingPlugins.length > 0 && (
                      <span className="block">
                        <span aria-hidden="true">⚠ </span>{t("transfer.import.missingPlugins", { plugins: p.missingPlugins.join(", ") })}
                      </span>
                    )}
                  </td>
                  <td className="py-2">
                    <NativeSelect
                      aria-label={t("transfer.import.decisionProject", { name: p.name })}
                      value={decisions.projects[p.id] ?? "ueberspringen"}
                      disabled={working || projectOptions(p.state).length < 2}
                      onChange={(e) => setDecisions(setProjectChoice(decisions, preview, p.id, e.target.value as ProjectDecision))}
                      className="h-8 w-56"
                    >
                      {projectOptions(p.state).map((o) => (
                        <option key={o} value={o}>
                          {projectChoiceLabel(o, t)}
                        </option>
                      ))}
                    </NativeSelect>
                    {p.state === "conflict" && <span className="block text-xs">{t("transfer.import.conflictNote")}</span>}
                  </td>
                </tr>
              ))}

              {preview.global && (
                <tr className="border-b align-top" data-testid="row-global">
                  <th scope="row" className="py-2 pr-3 font-medium">{t("transfer.import.global")}</th>
                  <td className="py-2 pr-3">{preview.global.differences.length === 0 ? t("transfer.import.unchanged") : t("transfer.import.differences", { count: preview.global.differences.length })}</td>
                  <td className="py-2 pr-3 text-xs">
                    {preview.global.differences.length > 0 ? t("transfer.import.differingKeys", { keys: preview.global.differences.map((d) => d.key).join(", ") }) : t("transfer.import.noDifferences")}
                    {preview.global.onlyHere.length > 0 && <span className="block">{t("transfer.import.onlyHere", { keys: preview.global.onlyHere.join(", ") })}</span>}
                  </td>
                  <td className="py-2">
                    <NativeSelect aria-label={t("transfer.import.decisionGlobal")} value={decisions.global ? "ja" : "nein"} disabled={working} onChange={(e) => setDecisions({ ...decisions, global: e.target.value === "ja" })} className="h-8 w-56">
                      <option value="nein">{t("transfer.import.skip")}</option>
                      <option value="ja">{t("transfer.import.adopt")}</option>
                    </NativeSelect>
                  </td>
                </tr>
              )}

              {preview.plugins && (
                <tr className="border-b align-top" data-testid="row-plugins">
                  <th scope="row" className="py-2 pr-3 font-medium">{t("transfer.import.plugins")}</th>
                  <td className="py-2 pr-3">{preview.plugins.some((p) => p.state !== "same") ? t("transfer.import.pluginsDiffer") : t("transfer.import.unchanged")}</td>
                  <td className="py-2 pr-3 text-xs">
                    <ul>
                      {preview.plugins.map((pl) => (
                        <li key={pl.name}>
                          {pl.name}: {pl.state === "new" ? t("transfer.import.pluginNew") : pl.state === "same" ? t("transfer.import.pluginSame") : t("transfer.import.pluginDiffers", { keys: pl.differingKeys.join(", ") })}
                          {!pl.loaded && (
                            <>
                              {" "}
                              <span aria-hidden="true">⚠ </span>{t("transfer.import.pluginNotLoaded")}
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="py-2">
                    <NativeSelect aria-label={t("transfer.import.decisionPlugins")} value={decisions.plugins ? "ja" : "nein"} disabled={working} onChange={(e) => setDecisions({ ...decisions, plugins: e.target.value === "ja" })} className="h-8 w-56">
                      <option value="nein">{t("transfer.import.skip")}</option>
                      <option value="ja">{t("transfer.import.adopt")}</option>
                    </NativeSelect>
                  </td>
                </tr>
              )}

              {preview.skills?.map((k) => (
                <tr key={`s-${k.name}`} className="border-b align-top" data-testid={`row-skill-${k.name}`}>
                  <th scope="row" className="py-2 pr-3 font-medium">{t("transfer.import.skillRow", { name: k.name })}</th>
                  <td className="py-2 pr-3">{k.status === "new" ? t("transfer.import.skillNew") : k.status === "same" ? t("transfer.import.skillSame") : k.status === "differs" ? t("transfer.import.skillDiffers") : t("transfer.import.skillInvalid", { problem: k.problem ?? "" })}</td>
                  <td className="py-2 pr-3 text-xs">{t("transfer.import.skillContent", { stand: k.stand, files: k.files, size: formatBytes(k.bytes, format), source: k.source })}</td>
                  <td className="py-2">
                    <NativeSelect aria-label={t("transfer.import.decisionSkill", { name: k.name })} value={decisions.skills?.[k.name] === true && skillAdoptable(k) ? "ja" : "nein"} disabled={working || !skillAdoptable(k)} onChange={(e) => setDecisions({ ...decisions, skills: { ...decisions.skills, [k.name]: e.target.value === "ja" } })} className="h-8 w-56">
                      <option value="nein">{t("transfer.import.skip")}</option>
                      {skillAdoptable(k) && <option value="ja">{t("transfer.import.adopt")}</option>}
                    </NativeSelect>
                  </td>
                </tr>
              ))}

              {preview.users?.items.map((u) => (
                <tr key={`u-${u.id}`} className="border-b align-top" data-testid={`row-user-${u.displayName}`}>
                  <th scope="row" className="py-2 pr-3 font-medium">{t("transfer.import.user", { name: u.displayName })}</th>
                  <td className="py-2 pr-3">
                    <StateCell state={u.state} t={t} />
                  </td>
                  <td className="py-2 pr-3 text-xs">
                    {t("transfer.import.userRole", { role: u.role })}
                    {u.roleDiffers && ` ${t("transfer.import.roleDiffers")}`}
                  </td>
                  <td className="py-2">
                    <NativeSelect
                      aria-label={t("transfer.import.decisionUser", { name: u.displayName })}
                      value={decisions.users[u.id] ?? "ueberspringen"}
                      disabled={working || preview.users?.authActive !== true || userOptions(u.state).length < 2}
                      onChange={(e) => setDecisions(setUserChoice(decisions, preview, u.id, e.target.value as UserChoice))}
                      className="h-8 w-56"
                    >
                      {userOptions(u.state).map((o) => (
                        <option key={o} value={o}>
                          {userChoiceLabel(o, t)}
                        </option>
                      ))}
                    </NativeSelect>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" onClick={() => void onImport()} disabled={working} data-testid="import-submit">
              {t("transfer.import.submit")}
            </Button>
            <Button type="button" variant="outline" onClick={reset} disabled={working}>
              {t("transfer.import.cancel")}
            </Button>
            {summary && (
              <span className="text-sm" data-testid="import-summary">
                {summaryText(summary, t)}
              </span>
            )}
          </div>
        </div>
      )}

      {phase === "done" && report && (
        <div className="space-y-3" data-testid="import-report" aria-live="polite">
          <Alert variant={report.filesIncomplete ? "warning" : "success"}>
            <span aria-hidden="true">{report.filesIncomplete ? "⚠ " : "✔ "}</span>
            <strong>{report.filesIncomplete ? t("transfer.import.donePartial") : t("transfer.import.done")}</strong>
            {report.filesIncomplete && ` ${t("transfer.import.partialNote")}`}
          </Alert>
          <h3 className="font-medium">{t("transfer.import.imported")}</h3>
          <ul className="text-sm" data-testid="report-imported">
            {reportLines(report, t).map((l) => (
              <li key={l.label}>
                {l.label}: {l.value}
              </li>
            ))}
          </ul>
          <h3 className="font-medium">{t("transfer.import.skipped", { count: report.skippedTotal })}</h3>
          {report.skipped.length === 0 ? (
            <p className="text-sm">{t("transfer.import.nothingSkipped")}</p>
          ) : (
            <ul className="text-sm" data-testid="report-skipped">
              {report.skipped.map((s, i) => (
                <li key={i}>
                  {skippedKindLabel(s.kind, t)} {s.id}: {s.reason}
                </li>
              ))}
              {report.skippedTotal > report.skipped.length && <li>{t("transfer.import.moreSkipped", { count: report.skippedTotal - report.skipped.length })}</li>}
            </ul>
          )}
          {report.warnings.length > 0 && (
            <div className="space-y-1" data-testid="report-warnings">
              <h3 className="font-medium">{t("transfer.import.warnings")}</h3>
              <ul className="text-sm">
                {classifyWarnings(report.warnings, t).map((w, i) => (
                  <li key={i}>
                    <span aria-hidden="true">{w.symbol} </span>
                    {w.text}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Button type="button" variant="outline" onClick={reset}>
            {t("transfer.import.another")}
          </Button>
        </div>
      )}
    </div>
  );
}
