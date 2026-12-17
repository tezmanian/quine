"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { deleteAutomationAction, runAutomationAction, saveAutomationAction, toggleAutomationAction } from "@/app/actions";
import type { ActionState } from "@/app/actions";
import { FormFeedback } from "@/components/form-feedback";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { AUTOMATION_FORMAT_NAMES, MAX_TIMEOUT_MINUTES, MIN_TIMEOUT_MINUTES, formatDuration, formatTime, sortFindings, statusClass, triggerFormValue, triggerKey } from "@/lib/automations";
import type { AutomationRunView, AutomationView, AutomationsView } from "@/lib/types";

export interface AutomationsBoardProps {
  projectId: string;
  view: AutomationsView;
  /** Läufe je Automatisierung (neueste zuerst); fehlt ein Eintrag, gibt es noch keinen Lauf */
  runs: Record<string, AutomationRunView[]>;
  /** `can(me, "configureAutomations", projectId)`: ohne Recht nur Anzeige (der Server prüft trotzdem) */
  canConfigure: boolean;
}

type FormState = ActionState | undefined;

/** Anlegen (ohne `automation`) oder Ändern; der Befehl ist ein Textfeld, nie HTML. Neue Einträge sind aus. */
function EditForm({ projectId, automation, onDone }: { projectId: string; automation?: AutomationView; onDone?: () => void }) {
  const t = useT();
  const [state, run, pending] = useActionState<FormState, FormData>(async (prev, form) => {
    const next = await saveAutomationAction(prev, form);
    if (next.ok) onDone?.();
    return next;
  }, undefined);
  const key = automation?.id ?? "new";
  const id = (f: string) => `automation-${key}-${f}`;
  return (
    <form action={run} className="space-y-2 rounded border p-3" data-testid={`automation-form-${key}`}>
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="automationId" value={automation?.id ?? ""} />
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={id("name")}>{t("automations.name")}</Label>
          <Input id={id("name")} name="name" maxLength={80} defaultValue={automation?.name ?? ""} required />
        </div>
        <div className="space-y-1">
          <Label htmlFor={id("type")}>{t("automations.type")}</Label>
          <NativeSelect id={id("type")} name="type" defaultValue="audit" disabled>
            <option value="audit">{t("automations.typeLabel.audit")}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={id("trigger")}>{t("automations.trigger")}</Label>
          <NativeSelect id={id("trigger")} name="trigger" defaultValue={automation ? triggerFormValue(automation.trigger) : "daily"}>
            <option value="daily">{t("automations.triggerLabel.daily")}</option>
            <option value="weekly">{t("automations.triggerLabel.weekly")}</option>
            <option value="after-merge">{t("automations.triggerLabel.afterMerge")}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={id("format")}>{t("automations.format")}</Label>
          <NativeSelect id={id("format")} name="format" defaultValue={automation?.format ?? "npm-audit"}>
            {AUTOMATION_FORMAT_NAMES.map((f) => (
              <option key={f} value={f}>
                {t(`automations.formatLabel.${f}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <div className="space-y-1">
        <Label htmlFor={id("command")}>{t("automations.command")}</Label>
        <Textarea id={id("command")} name="command" rows={2} maxLength={1000} spellCheck={false} autoComplete="off" className="font-mono text-xs" defaultValue={automation?.command ?? ""} required />
        <p className="text-xs text-muted-foreground">{t("automations.commandHelp")}</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor={id("timeout")}>{t("automations.timeout")}</Label>
        <Input id={id("timeout")} name="timeoutMinutes" type="number" min={MIN_TIMEOUT_MINUTES} max={MAX_TIMEOUT_MINUTES} className="w-28" defaultValue={automation?.timeoutMinutes ?? ""} />
        <p className="text-xs text-muted-foreground">{t("automations.timeoutHelp")}</p>
      </div>
      {!automation && <p className="text-xs text-muted-foreground">{t("automations.createHelp")}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending} data-testid={`automation-save-${key}`}>
          {automation ? t("automations.save") : t("automations.create")}
        </Button>
        {onDone && (
          <Button type="button" size="sm" variant="outline" onClick={onDone}>
            {t("automations.cancel")}
          </Button>
        )}
      </div>
      <FormFeedback state={state} />
    </form>
  );
}

/** Ein kleines Formular mit einer Schaltfläche (Ein-/Ausschalten, Ausführen) */
function ActionForm({ action, projectId, automationId, extra, label, testId, variant = "outline" }: { action: (prev: FormState, form: FormData) => Promise<ActionState>; projectId: string; automationId: string; extra?: Record<string, string>; label: string; testId: string; variant?: "outline" | "default" }) {
  const [state, run, pending] = useActionState<FormState, FormData>(action, undefined);
  return (
    <form action={run} className="inline-flex flex-col gap-1">
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="automationId" value={automationId} />
      {Object.entries(extra ?? {}).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <Button type="submit" size="sm" variant={variant} disabled={pending} data-testid={testId}>
        {label}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}

function DeleteForm({ projectId, automation }: { projectId: string; automation: AutomationView }) {
  const t = useT();
  const [state, run, pending] = useActionState<FormState, FormData>(deleteAutomationAction, undefined);
  return (
    <form action={run} className="inline-flex flex-col gap-1">
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="automationId" value={automation.id} />
      <label className="flex items-center gap-1 text-xs">
        <input type="checkbox" name="confirm" value="yes" className="h-3.5 w-3.5" data-testid={`automation-confirm-${automation.id}`} />
        {t("automations.confirmDelete")}
      </label>
      <Button type="submit" size="sm" variant="destructive" disabled={pending} data-testid={`automation-delete-${automation.id}`}>
        {t("automations.delete")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}

/**
 * Ein Lauf. „Nicht ausgeführt“ und „Fehler“ sind auffällig und nie ein Lauf ohne Befunde; die Befund-Tabelle gibt es nur, wenn der Server
 * `findings` liefert. Ausgabe, Grund und Befundtexte sind fremder Text und stehen nur als Text im Baum (React-Escaping, nie HTML).
 */
function RunRow({ run }: { run: AutomationRunView }) {
  const t = useT();
  const findings = run.findings === undefined ? undefined : sortFindings(run.findings);
  return (
    <li className="space-y-2 rounded border p-2 text-sm" data-testid={`automation-run-${run.id}`} data-status={run.status}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded border px-1.5 py-0.5 text-xs font-medium ${statusClass(run.status)}`} data-testid={`automation-run-status-${run.id}`}>
          {t(`automations.status.${run.status}`)}
        </span>
        <span className="text-xs text-muted-foreground">{t(`automations.runTrigger.${run.trigger}`)}</span>
        <span className="text-xs text-muted-foreground">
          {t("automations.finished")}: {formatTime(run.finishedAt)}
        </span>
        <span className="text-xs text-muted-foreground">
          {t("automations.duration")}: {formatDuration(run.durationMs)}
        </span>
        <span className="text-xs text-muted-foreground">
          {t("automations.exitCode")}: {run.exitCode === null ? t("automations.noExitCode") : run.exitCode}
        </span>
      </div>
      {run.status === "not-run" && (
        <Alert variant="warning" data-testid={`automation-run-notrun-${run.id}`}>
          <strong>{t("automations.notRun")}.</strong> {t("automations.notRunHint")} {run.reason ? t("automations.reason", { reason: run.reason }) : t("automations.noReason")}
        </Alert>
      )}
      {run.status === "error" && (
        <Alert variant="destructive" data-testid={`automation-run-error-${run.id}`}>
          {t("automations.errorHint")} {run.reason ? t("automations.reason", { reason: run.reason }) : t("automations.noReason")}
        </Alert>
      )}
      {run.status === "ok" && findings !== undefined && (
        <div data-testid={`automation-findings-${run.id}`}>
          <p className="text-xs font-medium">
            {t("automations.findings")}: {t("automations.findingsCount", { n: findings.length })}
          </p>
          {findings.length > 0 && (
            <table className="mt-1 w-full text-left text-xs">
              <thead>
                <tr className="text-muted-foreground">
                  <th className="pr-2 font-medium">{t("automations.package")}</th>
                  <th className="pr-2 font-medium">{t("automations.version")}</th>
                  <th className="pr-2 font-medium">{t("automations.severity")}</th>
                  <th className="pr-2 font-medium">{t("automations.advisory")}</th>
                  <th className="pr-2 font-medium">{t("automations.fixedVersion")}</th>
                  <th className="font-medium">{t("automations.path")}</th>
                </tr>
              </thead>
              <tbody>
                {findings.map((f, i) => (
                  <tr key={`${f.advisoryId}-${f.package}-${i}`} className="border-t align-top" data-testid="automation-finding-row">
                    <td className="pr-2 font-mono">{f.package}</td>
                    <td className="pr-2 font-mono">{f.version}</td>
                    <td className="pr-2">{["critical", "high", "moderate", "low"].includes(f.severity) ? t(`automations.severityLabel.${f.severity}`) : f.severity}</td>
                    <td className="pr-2 font-mono">{f.advisoryId}</td>
                    <td className="pr-2 font-mono">{f.fixedVersion ?? "–"}</td>
                    <td className="font-mono">{f.path ?? "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      <details>
        <summary className="cursor-pointer text-xs">{t("automations.output")}</summary>
        {run.output === "" ? (
          <p className="text-xs text-muted-foreground">{t("automations.noOutput")}</p>
        ) : (
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono text-xs" data-testid={`automation-run-output-${run.id}`}>
            {run.output}
          </pre>
        )}
        {run.outputTruncated && <p className="text-xs text-muted-foreground">{t("automations.outputTruncated")}</p>}
      </details>
    </li>
  );
}

function Row({ projectId, automation, runs, canConfigure }: { projectId: string; automation: AutomationView; runs: AutomationRunView[]; canConfigure: boolean }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  return (
    <li className="space-y-2 rounded border p-3" data-testid={`automation-${automation.id}`} data-enabled={automation.enabled ? "true" : "false"}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-medium">{automation.name}</span>
        <span className="text-xs text-muted-foreground">{t(`automations.typeLabel.${automation.type}`)}</span>
        <span className="text-xs">{t(`automations.triggerLabel.${triggerKey(automation.trigger)}`)}</span>
        <span className="text-xs">{t(`automations.formatLabel.${automation.format}`)}</span>
        <span className="text-xs">
          {t("automations.timeout")}: {automation.timeoutMinutes}
        </span>
        <span className={`rounded border px-1.5 py-0.5 text-xs ${automation.enabled ? "border-green-600 text-green-800" : "text-muted-foreground"}`} data-testid={`automation-state-${automation.id}`}>
          {automation.enabled ? t("automations.on") : t("automations.off")}
        </span>
      </div>
      <pre className="overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono text-xs" data-testid={`automation-command-${automation.id}`}>
        {automation.command}
      </pre>
      {canConfigure && (
        <div className="flex flex-wrap items-start gap-3">
          <ActionForm action={toggleAutomationAction} projectId={projectId} automationId={automation.id} extra={{ enabled: automation.enabled ? "no" : "yes" }} label={automation.enabled ? t("automations.switchOff") : t("automations.switchOn")} testId={`automation-toggle-${automation.id}`} />
          <ActionForm action={runAutomationAction} projectId={projectId} automationId={automation.id} label={t("automations.run")} testId={`automation-run-now-${automation.id}`} />
          <Button type="button" size="sm" variant="outline" onClick={() => setEditing((e) => !e)} data-testid={`automation-edit-${automation.id}`}>
            {t("automations.edit")}
          </Button>
          <DeleteForm projectId={projectId} automation={automation} />
        </div>
      )}
      {canConfigure && editing && <EditForm projectId={projectId} automation={automation} onDone={() => setEditing(false)} />}
      <details data-testid={`automation-runs-${automation.id}`}>
        <summary className="cursor-pointer text-sm">
          {t("automations.runs")} ({runs.length})
        </summary>
        {runs.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("automations.noRuns")}</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {runs.map((r) => (
              <RunRow key={r.id} run={r} />
            ))}
          </ul>
        )}
      </details>
    </li>
  );
}

/**
 * Reiter „Automatisierungen“ (Entscheidung 0047, Baustein C): Liste, Anlegen, Ändern, Ein-/Ausschalten, Löschen, „Jetzt ausführen“ und die
 * Läufe je Automatisierung. Bedienelemente gibt es nur mit dem Recht `configureAutomations` im Projekt (der Server prüft trotzdem).
 * Ist die Projekteinstellung `automations.enabled` aus, steht ein Hinweis da: Dann läuft nichts, auch nichts Eingeschaltetes.
 */
export function AutomationsBoard({ projectId, view, runs, canConfigure }: AutomationsBoardProps) {
  const t = useT();
  return (
    <Card data-testid="automations-board">
      <CardHeader>
        <CardTitle>{t("automations.title")}</CardTitle>
        <CardDescription>{t("automations.intro")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!view.enabled && (
          <Alert variant="warning" data-testid="automations-disabled">
            {t("automations.projectDisabled")}{" "}
            <Link href={`/projects/${encodeURIComponent(projectId)}?tab=settings`} className="underline">
              {t("automations.toSettings")}
            </Link>
          </Alert>
        )}
        {!canConfigure && (
          <p className="text-xs text-muted-foreground" data-testid="automations-readonly">
            {t("automations.readOnly")}
          </p>
        )}
        {view.automations.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="automations-empty">
            {t("automations.empty")}
          </p>
        ) : (
          <ul className="space-y-3">
            {view.automations.map((a) => (
              <Row key={a.id} projectId={projectId} automation={a} runs={runs[a.id] ?? []} canConfigure={canConfigure} />
            ))}
          </ul>
        )}
        {canConfigure && (
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">{t("automations.new")}</h3>
            <EditForm projectId={projectId} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
