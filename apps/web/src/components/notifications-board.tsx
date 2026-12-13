"use client";

import { useActionState, useState } from "react";
import { adoptNotificationTemplateAction, deleteNotificationAction, saveNotificationAction, testNotificationAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { NoPermission } from "@/components/no-permission";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect } from "@/components/ui/input";
import { useT } from "@/i18n/provider";
import { NOTIFICATION_EVENTS, NOTIFICATION_KINDS, secretNameOf, type NotificationKind, type NotificationTargetView } from "@/lib/notifications";

interface Props {
  /** Ohne Projekt: globale Vorlagen */
  projectId?: string;
  targets: NotificationTargetView[];
  /** Vorlagen zum Übernehmen (nur im Projekt) */
  templates?: NotificationTargetView[];
  /** Namen der Geheimnisse des Tresors (leer, wenn der Benutzer sie nicht sehen darf) */
  secretNames: string[];
  emailConfigured: boolean;
  limit?: number;
}

function TargetForm({ projectId, target, secretNames, emailConfigured, canInternal, isNew }: { projectId: string; target?: NotificationTargetView; secretNames: string[]; emailConfigured: boolean; canInternal: boolean; isNew: boolean }) {
  const t = useT();
  const [kind, setKind] = useState<NotificationKind>(target?.kind ?? "webhook");
  const [saveState, save, savePending] = useActionState(saveNotificationAction, undefined);
  const [deleteState, remove, deletePending] = useActionState(deleteNotificationAction, undefined);
  const [testState, test, testPending] = useActionState(testNotificationAction, undefined);
  const list = `secrets-${projectId || "global"}-${target?.id ?? "new"}`;
  const id = (name: string): string => `${list}-${name}`;
  return (
    <form action={save} className="space-y-3" data-testid={isNew ? "notification-new-form" : `notification-form-${target?.id}`}>
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="targetId" value={target?.id ?? "new"} />
      <datalist id={list}>
        {secretNames.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm" htmlFor={id("name")}>
          <span>{t("notifications.field.name")}</span>
          <Input id={id("name")} name="name" defaultValue={target?.name ?? ""} maxLength={80} required />
        </label>
        <label className="space-y-1 text-sm" htmlFor={id("kind")}>
          <span>{t("notifications.field.kind")}</span>
          <NativeSelect id={id("kind")} name="kind" value={kind} onChange={(e) => setKind(e.target.value as NotificationKind)} disabled={!isNew}>
            {NOTIFICATION_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`notifications.kind.${k}`)}
              </option>
            ))}
          </NativeSelect>
          {!isNew && <input type="hidden" name="kind" value={kind} />}
        </label>
      </div>
      {kind === "webhook" && (
        <label className="block space-y-1 text-sm" htmlFor={id("url")}>
          <span>{t("notifications.field.webhookUrl")}</span>
          <Input id={id("url")} name="url" list={list} defaultValue={secretNameOf(target?.url)} autoComplete="off" required data-testid="notification-url" />
        </label>
      )}
      {kind === "ntfy" && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm" htmlFor={id("url")}>
            <span>{t("notifications.field.ntfyUrl")}</span>
            <Input id={id("url")} name="url" defaultValue={target?.url ?? ""} autoComplete="off" />
          </label>
          <label className="space-y-1 text-sm" htmlFor={id("topic")}>
            <span>{t("notifications.field.topic")}</span>
            <Input id={id("topic")} name="topic" list={list} defaultValue={target?.topic ?? ""} autoComplete="off" required />
          </label>
        </div>
      )}
      {kind !== "email" && (
        <label className="block space-y-1 text-sm" htmlFor={id("token")}>
          <span>{t("notifications.field.token")}</span>
          <Input id={id("token")} name="token" list={list} defaultValue={secretNameOf(target?.token)} autoComplete="off" />
        </label>
      )}
      {kind === "email" && (
        <label className="block space-y-1 text-sm" htmlFor={id("to")}>
          <span>{t("notifications.field.to")}</span>
          <Input id={id("to")} name="to" defaultValue={(target?.to ?? []).join(", ")} autoComplete="off" required />
        </label>
      )}
      {kind !== "email" && <p className="text-xs text-muted-foreground">{t("notifications.help.secret")}</p>}
      {kind === "email" && !emailConfigured && (
        <p role="status" className="text-sm text-amber-700" data-testid="notification-email-off">
          {t("notifications.emailOff")}
        </p>
      )}
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">{t("notifications.field.events")}</legend>
        <div className="grid gap-1 sm:grid-cols-2">
          {NOTIFICATION_EVENTS.map((e) => (
            <label key={e} className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="events" value={e} defaultChecked={target?.events.includes(e) ?? false} data-testid={`notification-event-${e}`} />
              {t(`notifications.event.${e}`)}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t("notifications.field.quiet")}</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="space-y-1 text-xs">
            <span>{t("notifications.field.quietFrom")}</span>
            <Input name="quietFrom" defaultValue={target?.quiet?.from ?? ""} placeholder="22:00" maxLength={5} />
          </label>
          <label className="space-y-1 text-xs">
            <span>{t("notifications.field.quietTo")}</span>
            <Input name="quietTo" defaultValue={target?.quiet?.to ?? ""} placeholder="07:00" maxLength={5} />
          </label>
          <label className="space-y-1 text-xs">
            <span>{t("notifications.field.quietTz")}</span>
            <Input name="quietTz" defaultValue={target?.quiet?.tz ?? ""} placeholder="Europe/Berlin" />
          </label>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="quietUrgent" defaultChecked={target?.quiet?.urgent ?? false} />
          {t("notifications.field.quietUrgent")}
        </label>
        <p className="text-xs text-muted-foreground">{t("notifications.help.quiet")}</p>
      </fieldset>
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="enabled" defaultChecked={target?.enabled ?? true} data-testid="notification-enabled" />
          {t("notifications.field.enabled")}
        </label>
        {canInternal && kind !== "email" && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="internal" defaultChecked={target?.internal ?? false} />
            {t("notifications.field.internal")}
          </label>
        )}
        {!canInternal && target?.internal && <input type="hidden" name="internal" value="on" />}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={savePending} data-testid="notification-save">
          {t("notifications.button.save")}
        </Button>
        {!isNew && projectId !== "" && (
          <Button type="submit" size="sm" variant="secondary" formAction={test} disabled={testPending} data-testid="notification-test">
            {t("notifications.button.test")}
          </Button>
        )}
        {!isNew && (
          <Button type="submit" size="sm" variant="outline" formAction={remove} disabled={deletePending} data-testid="notification-delete">
            {t("notifications.button.delete")}
          </Button>
        )}
      </div>
      <FormFeedback state={saveState} />
      <FormFeedback state={testState} />
      <FormFeedback state={deleteState} />
    </form>
  );
}

function AdoptForm({ projectId, templates }: { projectId: string; templates: NotificationTargetView[] }) {
  const t = useT();
  const [state, adopt, pending] = useActionState(adoptNotificationTemplateAction, undefined);
  if (templates.length === 0) return null;
  return (
    <form action={adopt} className="flex flex-wrap items-center gap-2" data-testid="notification-adopt">
      <input type="hidden" name="projectId" value={projectId} />
      <NativeSelect name="templateId" aria-label={t("notifications.templates.adopt")} className="h-8 w-64">
        {templates.map((tpl) => (
          <option key={tpl.id} value={tpl.id}>
            {tpl.name}
          </option>
        ))}
      </NativeSelect>
      <Button type="submit" size="sm" variant="secondary" disabled={pending}>
        {t("notifications.templates.adopt")}
      </Button>
      <FormFeedback state={state} />
    </form>
  );
}

/**
 * Projekt › Benachrichtigungen (und globale Vorlagen): Ziele vom Typ Webhook, ntfy und E-Mail, Ereignisse, Ruhezeit, Testknopf.
 * Ohne das Recht nur die Liste (lesend). Der Server prüft jede Änderung; Geheimnisse erscheinen nur als Name.
 */
export function NotificationsBoard({ projectId = "", targets, templates = [], secretNames, emailConfigured, limit }: Props) {
  const t = useT();
  const isTemplates = projectId === "";
  const canEdit = useCan(isTemplates ? "manageNotificationTemplates" : "configureNotifications", isTemplates ? undefined : projectId);
  // Die Markierung „intern“ setzt nur ein Admin (Vorlagen sind ohnehin Admin-Sache)
  const isAdmin = useCan("manageNotificationTemplates");
  return (
    <div className="space-y-4" data-testid="notifications-board">
      <p className="text-sm text-muted-foreground">{t("notifications.intro")}</p>
      <p className="text-xs text-muted-foreground">{t("notifications.throttle")}</p>
      {!emailConfigured && (
        <p role="status" className="text-sm text-amber-700" data-testid="notifications-email-off">
          {t("notifications.emailOff")}
        </p>
      )}
      {!canEdit && <NoPermission action={isTemplates ? "manageNotificationTemplates" : "configureNotifications"} what={t("notifications.permissionWhat")} />}
      {targets.length === 0 ? (
        <p className="text-muted-foreground" data-testid="notifications-empty">
          {t("notifications.empty")}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="notifications-list">
          {targets.map((target) => (
            <li key={target.id} className="rounded-md border p-3" data-testid={`notification-${target.id}`}>
              <details>
                <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{target.name}</span>
                  <Badge variant="secondary">{t(`notifications.kind.${target.kind}`)}</Badge>
                  <Badge variant={target.enabled ? "default" : "outline"}>{target.enabled ? t("notifications.state.on") : t("notifications.state.off")}</Badge>
                  <span className="text-xs text-muted-foreground">{target.events.map((e) => t(`notifications.event.${e}`)).join(", ")}</span>
                </summary>
                <div className="pt-3">
                  {canEdit ? (
                    <TargetForm projectId={projectId} target={target} secretNames={secretNames} emailConfigured={emailConfigured} canInternal={isAdmin} isNew={false} />
                  ) : (
                    <p className="text-sm text-muted-foreground">{target.events.length === 0 ? "–" : target.events.map((e) => t(`notifications.event.${e}`)).join(", ")}</p>
                  )}
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      {canEdit && (limit === undefined || targets.length < limit) && (
        <details className="rounded-md border p-3" data-testid="notification-new">
          <summary className="cursor-pointer text-sm font-medium">{t("notifications.button.new")}</summary>
          <div className="pt-3">
            <TargetForm projectId={projectId} secretNames={secretNames} emailConfigured={emailConfigured} canInternal={isAdmin} isNew />
          </div>
        </details>
      )}
      {limit !== undefined && <p className="text-xs text-muted-foreground">{t("notifications.limit", { limit })}</p>}
      {canEdit && !isTemplates && <AdoptForm projectId={projectId} templates={templates} />}
    </div>
  );
}
