"use client";

import { useActionState, useState } from "react";
import { deleteSecretAction, setSecretAction, type McpActionState } from "@/app/actions";
import { FormFeedback } from "@/components/form-feedback";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { GLOBAL_SCOPE, secretsByScope, usageOf } from "@/lib/mcp";
import type { SecretMeta } from "@/lib/types";

export interface SecretsBoardProps {
  secrets: SecretMeta[];
  /** `false`: kein gültiger `QUINE_SECRETS_KEY`; Geheimnisse lassen sich nicht anlegen */
  available: boolean;
  /** Projekte für die Auswahl des Geltungsbereichs */
  projects: { id: string; name: string }[];
}

/**
 * Formular zum Setzen oder Ersetzen. Der Wert wird nie angezeigt und nie vorbelegt (`type=password`, `autocomplete=off`); nach dem
 * Absenden ist das Feld wieder leer (das Formular wird neu aufgebaut), der Zustand der Aktion enthält ihn nicht.
 */
export function SetSecretForm({ projects, available, scope, name }: { projects: SecretsBoardProps["projects"]; available: boolean; scope?: string; name?: string }) {
  const t = useT();
  const [state, run, pending] = useActionState<McpActionState | undefined, FormData>(setSecretAction, undefined);
  // Nach Erfolg neuer Schlüssel: das unkontrollierte Passwortfeld wird geleert
  const [round, setRound] = useState(0);
  const [handled, setHandled] = useState<McpActionState | undefined>(undefined);
  if (state?.ok && state !== handled) {
    setHandled(state);
    setRound((r) => r + 1);
  }
  const fe = state?.fieldErrors ?? {};
  const replace = name !== undefined;
  const suffix = replace ? `${scope}-${name}` : "new";
  return (
    <form action={run} autoComplete="off" className="flex flex-wrap items-end gap-2" data-testid={replace ? `secret-replace-${scope}-${name}` : "secret-form"}>
      {replace ? (
        <>
          <input type="hidden" name="scope" value={scope} />
          <input type="hidden" name="name" value={name} />
        </>
      ) : (
        <>
          <div className="space-y-1">
            <Label htmlFor={`secret-scope-${suffix}`}>{t("mcp.secrets.scope")}</Label>
            <NativeSelect id={`secret-scope-${suffix}`} name="scope" defaultValue={scope ?? GLOBAL_SCOPE} disabled={!available} className="w-auto">
              <option value={GLOBAL_SCOPE}>{t("mcp.secrets.global")}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`secret-name-${suffix}`}>{t("mcp.secrets.name")}</Label>
            <Input id={`secret-name-${suffix}`} name="name" maxLength={60} disabled={!available} autoComplete="off" placeholder="GITHUB_TOKEN" className="font-mono" />
            {fe["name"] && (
              <p role="alert" className="text-xs text-red-700">
                {fe["name"]}
              </p>
            )}
          </div>
        </>
      )}
      <div className="space-y-1">
        <Label htmlFor={`secret-value-${suffix}`}>{replace ? t("mcp.secrets.newValue") : t("mcp.secrets.value")}</Label>
        <Input key={round} id={`secret-value-${suffix}`} name="value" type="password" autoComplete="off" disabled={!available} data-testid={`secret-value-${suffix}`} />
        {fe["value"] && (
          <p role="alert" className="text-xs text-red-700">
            {fe["value"]}
          </p>
        )}
      </div>
      <Button type="submit" size="sm" disabled={pending || !available} data-testid={replace ? `secret-replace-save-${scope}-${name}` : "secret-save"}>
        {replace ? t("mcp.secrets.replace") : t("mcp.secrets.set")}
      </Button>
      <div className="basis-full">
        <FormFeedback state={state} />
      </div>
    </form>
  );
}

function DeleteSecret({ secret }: { secret: SecretMeta }) {
  const t = useT();
  const [state, run, pending] = useActionState<McpActionState | undefined, FormData>(deleteSecretAction, undefined);
  const used = usageOf(secret);
  return (
    <form action={run} className="inline-flex flex-col gap-1" data-testid={`secret-delete-form-${secret.scope}-${secret.name}`}>
      <input type="hidden" name="scope" value={secret.scope} />
      <input type="hidden" name="name" value={secret.name} />
      <label className="flex items-center gap-1 text-xs">
        <input type="checkbox" name="confirm" value="yes" className="h-3.5 w-3.5" data-testid={`secret-confirm-${secret.scope}-${secret.name}`} />
        {t("mcp.secrets.confirm")}
      </label>
      <Button type="submit" size="sm" variant="destructive" disabled={pending || used.length > 0} title={used.length > 0 ? t("mcp.secrets.inUseHint") : undefined} data-testid={`secret-delete-${secret.scope}-${secret.name}`}>
        {t("mcp.secrets.delete")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}

/**
 * Seite „Geheimnisse“ (Entscheidung 0037, Baustein B): Namen, zuletzt geändert von/am und Verwendung; setzen, ersetzen, löschen.
 * Werte lassen sich nirgends anzeigen. Löschen ist gesperrt, solange ein Server das Geheimnis verwendet (der Server lehnt es ebenfalls ab).
 */
export function SecretsBoard({ secrets, available, projects }: SecretsBoardProps) {
  const t = useT();
  const groups = secretsByScope(secrets);
  const projectName = (scope: string): string => (scope === GLOBAL_SCOPE ? t("mcp.secrets.global") : (projects.find((p) => p.id === scope)?.name ?? scope));
  return (
    <div className="space-y-6" data-testid="secrets-board">
      {!available && (
        <Alert variant="warning" data-testid="secrets-unavailable">
          {t("mcp.secrets.unavailable")}
        </Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle>{t("mcp.secrets.addTitle")}</CardTitle>
          <CardDescription>{t("mcp.secrets.addHelp")}</CardDescription>
        </CardHeader>
        <CardContent>
          <SetSecretForm projects={projects} available={available} />
        </CardContent>
      </Card>
      {groups.length === 0 && (
        <p className="text-sm text-muted-foreground" data-testid="secrets-empty">
          {t("mcp.secrets.empty")}
        </p>
      )}
      {groups.map((g) => (
        <Card key={g.scope} data-testid={`secrets-scope-${g.scope}`}>
          <CardHeader>
            <CardTitle>{g.scope === GLOBAL_SCOPE ? t("mcp.secrets.globalTitle") : t("mcp.secrets.projectTitle", { project: projectName(g.scope) })}</CardTitle>
          </CardHeader>
          <CardContent>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground">
                  <th className="py-1 pr-3 font-medium">{t("mcp.secrets.name")}</th>
                  <th className="py-1 pr-3 font-medium">{t("mcp.secrets.changed")}</th>
                  <th className="py-1 pr-3 font-medium">{t("mcp.secrets.usedIn")}</th>
                  <th className="py-1 font-medium">{t("mcp.secrets.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {g.secrets.map((s) => (
                  <tr key={s.name} className="border-t align-top" data-testid={`secret-row-${s.scope}-${s.name}`}>
                    <td className="py-2 pr-3 font-mono">{s.name}</td>
                    <td className="py-2 pr-3 text-xs" data-testid={`secret-changed-${s.scope}-${s.name}`}>
                      {t("mcp.secrets.changedBy", { by: s.updatedBy, at: s.updatedAt.slice(0, 16).replace("T", " ") })}
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs" data-testid={`secret-used-${s.scope}-${s.name}`}>
                      {usageOf(s).length > 0 ? usageOf(s).join(", ") : t("mcp.secrets.unused")}
                    </td>
                    <td className="space-y-2 py-2">
                      <SetSecretForm projects={projects} available={available} scope={s.scope} name={s.name} />
                      <DeleteSecret secret={s} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
