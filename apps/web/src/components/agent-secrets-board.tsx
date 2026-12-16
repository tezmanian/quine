"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { deleteAgentSecretAction, setAgentSecretAction, testAgentSecretAction, type AgentSecretActionState } from "@/app/actions";
import { FormFeedback } from "@/components/form-feedback";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { hasOwnValue, lastChange, sortSecrets, sourceKey } from "@/lib/agent-secrets";
import type { AgentSecretView, AgentSecretsView } from "@/lib/types";

export interface AgentSecretsBoardProps {
  view: AgentSecretsView;
  /** Mit Projekt: Überschreibung für dieses Projekt; ohne: globaler Wert */
  projectId?: string;
}

const hidden = (projectId: string | undefined, name: string) => (
  <>
    <input type="hidden" name="name" value={name} />
    {projectId !== undefined && <input type="hidden" name="projectId" value={projectId} />}
  </>
);

/**
 * Setzen oder Ersetzen. Der Wert wird nie angezeigt und nie vorbelegt (`type=password`, bei rotierenden Namen ein Textfeld für den Inhalt von
 * `auth.json`, ebenfalls leer, ohne Autovervollständigung); nach Erfolg wird das Feld neu aufgebaut und ist leer. Der Zustand der Aktion enthält ihn nie.
 */
function SetForm({ secret, projectId, replace }: { secret: AgentSecretView; projectId: string | undefined; replace: boolean }) {
  const t = useT();
  const [state, run, pending] = useActionState<AgentSecretActionState | undefined, FormData>(setAgentSecretAction, undefined);
  const [round, setRound] = useState(0);
  const [handled, setHandled] = useState<AgentSecretActionState | undefined>(undefined);
  if (state?.ok && state !== handled) {
    setHandled(state);
    setRound((r) => r + 1);
  }
  const id = `agent-secret-value-${projectId ?? "global"}-${secret.name}`;
  return (
    <form action={run} autoComplete="off" className="space-y-1" data-testid={`agent-secret-set-${secret.name}`}>
      {hidden(projectId, secret.name)}
      <Label htmlFor={id}>{replace ? t("agentSecrets.newValue") : t("agentSecrets.value")}</Label>
      <div className="flex flex-wrap items-end gap-2">
        {secret.rotating ? (
          <Textarea key={round} id={id} name="value" rows={3} autoComplete="off" spellCheck={false} className="w-80 font-mono text-xs" data-testid={`agent-secret-value-${secret.name}`} />
        ) : (
          <Input key={round} id={id} name="value" type="password" autoComplete="off" data-testid={`agent-secret-value-${secret.name}`} />
        )}
        <Button type="submit" size="sm" disabled={pending} data-testid={`agent-secret-save-${secret.name}`}>
          {replace ? t("agentSecrets.replace") : t("agentSecrets.set")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{secret.rotating ? t("agentSecrets.authJsonHelp") : t("agentSecrets.valueHelp")}</p>
      <FormFeedback state={state} />
    </form>
  );
}

function DeleteForm({ secret, projectId }: { secret: AgentSecretView; projectId: string | undefined }) {
  const t = useT();
  const [state, run, pending] = useActionState<AgentSecretActionState | undefined, FormData>(deleteAgentSecretAction, undefined);
  return (
    <form action={run} className="inline-flex flex-col gap-1" data-testid={`agent-secret-delete-form-${secret.name}`}>
      {hidden(projectId, secret.name)}
      <label className="flex items-center gap-1 text-xs">
        <input type="checkbox" name="confirm" value="yes" className="h-3.5 w-3.5" data-testid={`agent-secret-confirm-${secret.name}`} />
        {t("agentSecrets.confirm")}
      </label>
      <Button type="submit" size="sm" variant="destructive" disabled={pending} data-testid={`agent-secret-delete-${secret.name}`}>
        {t("agentSecrets.delete")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}

/** „Anmeldung testen“: das Ergebnis zeigt nur Erfolg oder Fehler und dass nur das Format geprüft wurde, nie einen Wert oder ein Detail */
function TestForm({ secret, projectId }: { secret: AgentSecretView; projectId: string | undefined }) {
  const t = useT();
  const [state, run, pending] = useActionState<AgentSecretActionState | undefined, FormData>(testAgentSecretAction, undefined);
  const test = state?.ok ? state.test : undefined;
  return (
    <form action={run} className="space-y-1" data-testid={`agent-secret-test-form-${secret.name}`}>
      {hidden(projectId, secret.name)}
      <Button type="submit" size="sm" variant="outline" disabled={pending} data-testid={`agent-secret-test-${secret.name}`}>
        {pending ? t("agentSecrets.testing") : t("agentSecrets.test")}
      </Button>
      {test && (
        <Alert variant={test.mode !== "format" ? "warning" : test.ok ? "success" : "destructive"} data-testid={`agent-secret-test-result-${secret.name}`}>
          {test.mode === "env" ? t("agentSecrets.testEnv") : test.mode === "none" ? t("agentSecrets.testNone") : `${test.ok ? t("agentSecrets.testOk") : t("agentSecrets.testFailed")}. ${t("agentSecrets.testFormatOnly")}`}
        </Alert>
      )}
      {state && !state.ok && <FormFeedback state={state} />}
    </form>
  );
}

function Row({ secret, projectId, writable }: { secret: AgentSecretView; projectId: string | undefined; writable: boolean }) {
  const t = useT();
  const source = sourceKey(secret);
  const change = lastChange(secret, projectId);
  const own = hasOwnValue(secret, projectId);
  const hint = source === "env" || source === "none" || source === "unknown" ? t(`agentSecrets.sourceHint.${source}`) : undefined;
  return (
    <tr className="border-t align-top" data-testid={`agent-secret-row-${secret.name}`}>
      <td className="py-2 pr-3 font-mono">
        {secret.name}
        {secret.rotating && <div className="font-sans text-xs text-muted-foreground">{t("agentSecrets.rotating")}</div>}
      </td>
      <td className="py-2 pr-3 font-mono text-xs" data-testid={`agent-secret-plugins-${secret.name}`}>
        {secret.plugins.join(", ")}
      </td>
      <td className="py-2 pr-3 text-xs">
        <span className="rounded border px-1.5 py-0.5" data-testid={`agent-secret-source-${secret.name}`} data-source={source} title={hint}>
          {t(`agentSecrets.sourceLabel.${source}`)}
        </span>
      </td>
      <td className="py-2 pr-3 text-xs" data-testid={`agent-secret-changed-${secret.name}`}>
        {change ? t("agentSecrets.changedBy", { by: change.by, at: change.at }) : t("agentSecrets.never")}
      </td>
      <td className="space-y-2 py-2">
        {writable && (
          <>
            <SetForm secret={secret} projectId={projectId} replace={own} />
            <div className="flex flex-wrap items-start gap-3">
              <TestForm secret={secret} projectId={projectId} />
              {own && <DeleteForm secret={secret} projectId={projectId} />}
            </div>
          </>
        )}
      </td>
    </tr>
  );
}

/**
 * Abschnitt „Zugangsdaten“ der Agenten (Entscheidung 0048, Baustein C) auf der Seite „Agenten“ und, mit `projectId`, als Überschreibung im Projekt.
 * Eine Zeile je Name aus den Manifesten der Agent-Plugins, kein Sonderfall je Agent. Werte lassen sich nirgends anzeigen. Ohne `QUINE_SECRETS_KEY`
 * gibt es nur den Hinweis, keine Felder und Knöpfe.
 */
export function AgentSecretsBoard({ view, projectId }: AgentSecretsBoardProps) {
  const t = useT();
  const rows = sortSecrets(view.secrets);
  return (
    <Card data-testid="agent-secrets-board">
      <CardHeader>
        <CardTitle>{projectId === undefined ? t("agentSecrets.title") : t("agentSecrets.projectTitle")}</CardTitle>
        <CardDescription>{projectId === undefined ? t("agentSecrets.intro") : t("agentSecrets.projectIntro")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!view.available && (
          <Alert variant="warning" data-testid="agent-secrets-unavailable">
            {t("agentSecrets.unavailable")}
          </Alert>
        )}
        {view.available && !view.enabled && (
          <Alert variant="warning" data-testid="agent-secrets-disabled">
            {t("agentSecrets.disabled")}{" "}
            <Link href="/settings" className="underline">
              {t("agentSecrets.toSettings")}
            </Link>
          </Alert>
        )}
        {view.available && <p className="text-xs text-muted-foreground">{t("agentSecrets.workerNote")}</p>}
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="agent-secrets-empty">
            {t("agentSecrets.empty")}
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-xs text-muted-foreground">
                <th className="py-1 pr-3 font-medium">{t("agentSecrets.name")}</th>
                <th className="py-1 pr-3 font-medium">{t("agentSecrets.plugins")}</th>
                <th className="py-1 pr-3 font-medium">{t("agentSecrets.source")}</th>
                <th className="py-1 pr-3 font-medium">{t("agentSecrets.changed")}</th>
                <th className="py-1 font-medium">{t("agentSecrets.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <Row key={s.name} secret={s} projectId={projectId} writable={view.available} />
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}
