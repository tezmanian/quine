"use client";

import { useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/input";
import {
  MAX_UPLOAD_BYTES,
  PROJECT_CHOICE_LABEL,
  SKIPPED_KIND_LABEL,
  STATE_LABEL,
  USER_CHOICE_LABEL,
  classifyWarnings,
  defaultDecisions,
  formatBytes,
  projectOptions,
  reportLines,
  setProjectChoice,
  setUserChoice,
  summarize,
  summaryText,
  toImportDecisions,
  tooLargeMessage,
  transferErrorMessage,
  userOptions,
  type DecisionState,
  type UserChoice,
} from "@/lib/transfer";
import type { ImportPreview, ImportReport, ProjectDecision, TransferState } from "@/lib/types";

type Phase = "idle" | "uploading" | "preview" | "importing" | "done";

async function readError(res: Response): Promise<string> {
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
  return transferErrorMessage(res.status, code, message);
}

const StateCell = ({ state }: { state: TransferState }) => (
  <span data-testid="state">
    <span aria-hidden="true">{STATE_LABEL[state].symbol} </span>
    {STATE_LABEL[state].text}
  </span>
);

/** Import: Datei wählen → Vorschau mit Entscheidung je Eintrag → Importieren → Bericht. Alles läuft über `/api/transfer/*`. */
export function TransferImport() {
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
      setError(tooLargeMessage(file.size));
      setPhase("idle");
      return;
    }
    busy.current = true;
    setPhase("uploading");
    try {
      // Die Datei geht als Strom (kein Einlesen in den Speicher) an den Route Handler
      const res = await fetch("/api/transfer/preview", { method: "POST", headers: { "content-type": "application/gzip" }, body: file });
      if (!res.ok) {
        setError(await readError(res));
        setPhase("idle");
        return;
      }
      const p = (await res.json()) as ImportPreview;
      setPreview(p);
      setDecisions(defaultDecisions(p));
      setPhase("preview");
    } catch {
      setError("Die Datei konnte nicht hochgeladen werden. Bitte noch einmal versuchen.");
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
        const message = await readError(res);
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
      setError("Der Import ist fehlgeschlagen (keine Antwort). Bitte die Datei erneut hochladen.");
      setPhase("preview");
    } finally {
      busy.current = false;
    }
  }

  const working = phase === "uploading" || phase === "importing";
  const summary = preview && decisions ? summarize(preview, decisions) : undefined;
  const warnings = classifyWarnings(preview?.warnings ?? []);

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <label htmlFor="import-file" className="text-sm font-medium">
          Exportdatei (.json.gz)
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
        {phase === "uploading" && <p>Datei wird hochgeladen und geprüft …</p>}
        {phase === "importing" && <p>Import läuft …</p>}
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
            Datei von {new Date(preview.file.exportedAt).toLocaleString("de-DE")}, Quine {preview.file.quineVersion}, {formatBytes(preview.file.packedBytes)} gepackt. Enthält:{" "}
            {preview.file.included.join(", ") || "–"}. Die Vorschau gilt bis {new Date(preview.expiresAt).toLocaleTimeString("de-DE")} (30 Minuten).
          </p>

          {warnings.length > 0 && (
            <div role="alert" className="space-y-2 rounded-lg border-2 border-amber-500 bg-amber-50 p-4 text-amber-950" data-testid="import-warnings">
              <p className="font-semibold">
                <span aria-hidden="true">⚠ </span>Bitte vor dem Importieren lesen ({warnings.length})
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
            <caption className="sr-only">Einträge der Exportdatei mit Entscheidung</caption>
            <thead>
              <tr className="border-b text-muted-foreground">
                <th scope="col" className="py-2 pr-3 font-medium">Eintrag</th>
                <th scope="col" className="py-2 pr-3 font-medium">Zustand</th>
                <th scope="col" className="py-2 pr-3 font-medium">Inhalt</th>
                <th scope="col" className="py-2 font-medium">Entscheidung</th>
              </tr>
            </thead>
            <tbody>
              {preview.projects.map((p) => (
                <tr key={`p-${p.id}`} className="border-b align-top" data-testid={`row-project-${p.name}`}>
                  <th scope="row" className="py-2 pr-3 font-medium">
                    Projekt {p.name}
                    <span className="block text-xs font-normal text-muted-foreground">{p.repoUrl}</span>
                  </th>
                  <td className="py-2 pr-3">
                    <StateCell state={p.state} />
                  </td>
                  <td className="py-2 pr-3 text-xs">
                    {p.tasks} Aufgaben ({p.newTasks} neu), {p.plans} Pläne, {p.runs} Läufe, {p.eventLines} Ereigniszeilen, {p.patches} Patches, {p.settings} Einstellungen
                    {p.missingPlugins.length > 0 && (
                      <span className="block">
                        <span aria-hidden="true">⚠ </span>Plugins fehlen: {p.missingPlugins.join(", ")}
                      </span>
                    )}
                  </td>
                  <td className="py-2">
                    <NativeSelect
                      aria-label={`Entscheidung für Projekt ${p.name}`}
                      value={decisions.projects[p.id] ?? "ueberspringen"}
                      disabled={working || projectOptions(p.state).length < 2}
                      onChange={(e) => setDecisions(setProjectChoice(decisions, preview, p.id, e.target.value as ProjectDecision))}
                      className="h-8 w-56"
                    >
                      {projectOptions(p.state).map((o) => (
                        <option key={o} value={o}>
                          {PROJECT_CHOICE_LABEL[o]}
                        </option>
                      ))}
                    </NativeSelect>
                    {p.state === "conflict" && <span className="block text-xs">Gleiche ID, anderes Repo: wird übersprungen.</span>}
                  </td>
                </tr>
              ))}

              {preview.global && (
                <tr className="border-b align-top" data-testid="row-global">
                  <th scope="row" className="py-2 pr-3 font-medium">Globale Einstellungen</th>
                  <td className="py-2 pr-3">{preview.global.differences.length === 0 ? "＝ Unverändert" : `≠ ${preview.global.differences.length} Unterschiede`}</td>
                  <td className="py-2 pr-3 text-xs">
                    {preview.global.differences.length > 0 ? `Abweichende Schlüssel: ${preview.global.differences.map((d) => d.key).join(", ")}` : "Keine Unterschiede"}
                    {preview.global.onlyHere.length > 0 && <span className="block">Nur hier gesetzt (bleiben): {preview.global.onlyHere.join(", ")}</span>}
                  </td>
                  <td className="py-2">
                    <NativeSelect aria-label="Entscheidung für globale Einstellungen" value={decisions.global ? "ja" : "nein"} disabled={working} onChange={(e) => setDecisions({ ...decisions, global: e.target.value === "ja" })} className="h-8 w-56">
                      <option value="nein">Überspringen</option>
                      <option value="ja">Übernehmen</option>
                    </NativeSelect>
                  </td>
                </tr>
              )}

              {preview.plugins && (
                <tr className="border-b align-top" data-testid="row-plugins">
                  <th scope="row" className="py-2 pr-3 font-medium">Plugin-Konfiguration</th>
                  <td className="py-2 pr-3">{preview.plugins.some((p) => p.state !== "same") ? "≠ Unterschiede" : "＝ Unverändert"}</td>
                  <td className="py-2 pr-3 text-xs">
                    <ul>
                      {preview.plugins.map((pl) => (
                        <li key={pl.name}>
                          {pl.name}: {pl.state === "new" ? "neu" : pl.state === "same" ? "gleich" : `anders (${pl.differingKeys.join(", ")})`}
                          {!pl.loaded && (
                            <>
                              {" "}
                              <span aria-hidden="true">⚠ </span>Plugin hier nicht geladen
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="py-2">
                    <NativeSelect aria-label="Entscheidung für Plugin-Konfiguration" value={decisions.plugins ? "ja" : "nein"} disabled={working} onChange={(e) => setDecisions({ ...decisions, plugins: e.target.value === "ja" })} className="h-8 w-56">
                      <option value="nein">Überspringen</option>
                      <option value="ja">Übernehmen</option>
                    </NativeSelect>
                  </td>
                </tr>
              )}

              {preview.users?.items.map((u) => (
                <tr key={`u-${u.id}`} className="border-b align-top" data-testid={`row-user-${u.displayName}`}>
                  <th scope="row" className="py-2 pr-3 font-medium">Benutzer {u.displayName}</th>
                  <td className="py-2 pr-3">
                    <StateCell state={u.state} />
                  </td>
                  <td className="py-2 pr-3 text-xs">
                    Rolle {u.role}
                    {u.roleDiffers && " (weicht von der vorhandenen ab)"}
                  </td>
                  <td className="py-2">
                    <NativeSelect
                      aria-label={`Entscheidung für Benutzer ${u.displayName}`}
                      value={decisions.users[u.id] ?? "ueberspringen"}
                      disabled={working || preview.users?.authActive !== true || userOptions(u.state).length < 2}
                      onChange={(e) => setDecisions(setUserChoice(decisions, preview, u.id, e.target.value as UserChoice))}
                      className="h-8 w-56"
                    >
                      {userOptions(u.state).map((o) => (
                        <option key={o} value={o}>
                          {USER_CHOICE_LABEL[o]}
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
              Importieren
            </Button>
            <Button type="button" variant="outline" onClick={reset} disabled={working}>
              Abbrechen
            </Button>
            {summary && (
              <span className="text-sm" data-testid="import-summary">
                {summaryText(summary)}
              </span>
            )}
          </div>
        </div>
      )}

      {phase === "done" && report && (
        <div className="space-y-3" data-testid="import-report" aria-live="polite">
          <Alert variant={report.filesIncomplete ? "warning" : "success"}>
            <span aria-hidden="true">{report.filesIncomplete ? "⚠ " : "✔ "}</span>
            <strong>{report.filesIncomplete ? "Import teilweise abgeschlossen." : "Import abgeschlossen."}</strong>
            {report.filesIncomplete && " Die Datenbank ist übernommen, einzelne Dateien konnten nicht geschrieben werden. Die Datei bleibt bis zum Ablauf (30 Minuten) erhalten; „Importieren“ mit denselben Entscheidungen noch einmal versuchen oder die Datei erneut hochladen."}
          </Alert>
          <h3 className="font-medium">Übernommen</h3>
          <ul className="text-sm" data-testid="report-imported">
            {reportLines(report).map((l) => (
              <li key={l.label}>
                {l.label}: {l.value}
              </li>
            ))}
          </ul>
          <h3 className="font-medium">Übersprungen ({report.skippedTotal})</h3>
          {report.skipped.length === 0 ? (
            <p className="text-sm">Nichts übersprungen.</p>
          ) : (
            <ul className="text-sm" data-testid="report-skipped">
              {report.skipped.map((s, i) => (
                <li key={i}>
                  {SKIPPED_KIND_LABEL[s.kind] ?? s.kind} {s.id}: {s.reason}
                </li>
              ))}
              {report.skippedTotal > report.skipped.length && <li>… und {report.skippedTotal - report.skipped.length} weitere</li>}
            </ul>
          )}
          {report.warnings.length > 0 && (
            <div className="space-y-1" data-testid="report-warnings">
              <h3 className="font-medium">Warnungen</h3>
              <ul className="text-sm">
                {classifyWarnings(report.warnings).map((w, i) => (
                  <li key={i}>
                    <span aria-hidden="true">{w.symbol} </span>
                    {w.text}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Button type="button" variant="outline" onClick={reset}>
            Weitere Datei importieren
          </Button>
        </div>
      )}
    </div>
  );
}
