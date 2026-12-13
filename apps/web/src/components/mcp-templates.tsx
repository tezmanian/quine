"use client";

import { useActionState, useState } from "react";
import { deleteMcpTemplateAction, type McpActionState } from "@/app/actions";
import { FormFeedback } from "@/components/form-feedback";
import { McpServerForm } from "@/components/mcp-servers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useT } from "@/i18n/provider";
import { EMPTY_FORM, formFromServer } from "@/lib/mcp";
import type { McpServerView } from "@/lib/types";

/** Löschen einer Vorlage mit Rückfrage (`confirm=yes`); übernommene Server bleiben unberührt */
function DeleteTemplate({ template }: { template: McpServerView }) {
  const t = useT();
  const [state, run, pending] = useActionState<McpActionState | undefined, FormData>(deleteMcpTemplateAction, undefined);
  const [asking, setAsking] = useState(false);
  return (
    <form action={run} className="inline-flex flex-col gap-1">
      <input type="hidden" name="templateId" value={template.id} />
      <input type="hidden" name="confirm" value={asking ? "yes" : "no"} />
      {!asking ? (
        <Button type="button" size="sm" variant="destructive" onClick={() => setAsking(true)} data-testid={`mcp-template-delete-${template.id}`}>
          {t("mcp.delete")}
        </Button>
      ) : (
        <span className="inline-flex items-center gap-2 text-xs">
          {t("mcp.deleteAsk", { name: template.name })}
          <Button type="submit" size="sm" variant="destructive" disabled={pending} data-testid={`mcp-template-delete-confirm-${template.id}`}>
            {t("mcp.deleteConfirm")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(false)}>
            {t("mcp.cancel")}
          </Button>
        </span>
      )}
      {state && !state.ok && <FormFeedback state={state} />}
    </form>
  );
}

/** Pflege der globalen Vorlagen auf der Seite „Geheimnisse“ (nur Admins; die Seite prüft das Recht). Nur Verweise `secret:<name>`, nie Werte. */
export function McpTemplates({ templates, loadFailed = false }: { templates: McpServerView[]; loadFailed?: boolean }) {
  const t = useT();
  const [editing, setEditing] = useState<string | undefined>(undefined);
  const current = editing === undefined || editing === "new" ? undefined : templates.find((x) => x.id === editing);
  const done = (): void => setEditing(undefined);
  return (
    <Card data-testid="mcp-templates">
      <CardHeader>
        <CardTitle>{t("mcp.templates.title")}</CardTitle>
        <CardDescription>{t("mcp.templates.intro")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loadFailed ? (
          <p role="alert" className="text-sm text-red-700" data-testid="mcp-templates-error">
            {t("mcp.templates.loadError")}
          </p>
        ) : (
          <>
            {templates.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="mcp-templates-empty">
                {t("mcp.templates.empty")}
              </p>
            ) : (
              <ul className="space-y-2" data-testid="mcp-templates-list">
                {templates.map((x) => (
                  <li key={x.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3" data-testid={`mcp-template-${x.id}`}>
                    <span className="font-medium">{x.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">{x.id}</span>
                    <Badge variant="secondary">{t(`mcp.kind.${x.kind}`)}</Badge>
                    <Badge variant="outline">{t(`mcp.tools.${x.tools}`)}</Badge>
                    <Button type="button" size="sm" variant="outline" onClick={() => setEditing(x.id)} data-testid={`mcp-template-edit-${x.id}`}>
                      {t("mcp.edit")}
                    </Button>
                    <DeleteTemplate template={x} />
                  </li>
                ))}
              </ul>
            )}
            {editing === undefined ? (
              <Button type="button" size="sm" onClick={() => setEditing("new")} data-testid="mcp-template-add">
                {t("mcp.templates.add")}
              </Button>
            ) : editing === "new" ? (
              <McpServerForm key="new" template initial={EMPTY_FORM} isNew onDone={done} />
            ) : current ? (
              <McpServerForm key={current.id} template initial={formFromServer(current)} isNew={false} onDone={done} />
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
