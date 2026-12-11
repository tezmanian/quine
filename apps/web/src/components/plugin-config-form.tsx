"use client";

import { useActionState, useState } from "react";
import { savePluginConfigAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { toInputValue, type FormField } from "@/lib/config-form";
import { LOCAL_AUTH_PLUGIN, lacksAdmin, type AuthStatus } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

/** Formular aus dem `configSchema` eines Plugins. Das Schema liefert die Seite; gespeichert und geprüft wird auf dem Server. */
export function PluginConfigForm({ plugin, fields, values, authStatus }: { plugin: string; fields: FormField[]; values: Record<string, unknown>; authStatus?: AuthStatus }) {
  const t = useT();
  // Aussperr-Schutz: Wer auth-local ohne Admin einschaltet, legt den ersten Admin in derselben Aktion an.
  const needsAdmin = plugin === LOCAL_AUTH_PLUGIN && lacksAdmin(authStatus) && values["enabled"] !== true;
  const [enabling, setEnabling] = useState(false);
  const stepsOnly = plugin !== LOCAL_AUTH_PLUGIN && lacksAdmin(authStatus) && fields.some((f) => f.key === "enabled");
  const [state, action, pending] = useActionState(savePluginConfigAction, undefined);
  const fieldErrors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const allowed = useCan("configurePlugins");
  if (!allowed) return <NoPermission action="configurePlugins" what={t("plugins.permission")} />;

  return (
    <form action={action} className="space-y-3" data-testid={`plugin-config-${plugin}`}>
      <input type="hidden" name="plugin" value={plugin} />
      {fields.map((field) => {
        const id = `${plugin}-${field.key}`;
        const initial = toInputValue(field, values[field.key] ?? field.default);
        return (
          <div key={field.key} className="space-y-1">
            <Label htmlFor={id}>
              {field.title}
              {field.required ? " *" : ""}
            </Label>
            {field.kind === "boolean" ? (
              <div className="flex items-center gap-2">
                <input id={id} name={field.key} type="checkbox" defaultChecked={initial === "true"} className="size-4" onChange={field.key === "enabled" ? (e) => setEnabling(e.target.checked) : undefined} />
                <span className="text-sm">{field.description ?? t("settings.state.on")}</span>
              </div>
            ) : field.kind === "enum" ? (
              <NativeSelect id={id} name={field.key} defaultValue={initial}>
                {!field.required && <option value="">{t("plugins.defaultOption")}</option>}
                {field.options?.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </NativeSelect>
            ) : field.kind === "list" || field.kind === "json" ? (
              <Textarea id={id} name={field.key} rows={field.kind === "json" ? 6 : 3} defaultValue={initial} className={field.kind === "json" ? "font-mono" : ""} />
            ) : (
              <Input
                id={id}
                name={field.key}
                type={field.kind === "string" ? "text" : "number"}
                step={field.kind === "integer" ? 1 : "any"}
                {...(field.min !== undefined ? { min: field.min } : {})}
                {...(field.max !== undefined ? { max: field.max } : {})}
                defaultValue={initial}
                placeholder={field.default === undefined ? "" : t("plugins.defaultPlaceholder", { value: String(field.default) })}
              />
            )}
            {field.kind === "list" && <p className="text-xs text-muted-foreground">{t("plugins.listHint")}</p>}
            {field.description && field.kind !== "boolean" && <p className="text-xs text-muted-foreground">{field.description}</p>}
            {fieldErrors[field.key] && <p className="text-xs text-red-700">{fieldErrors[field.key]}</p>}
          </div>
        );
      })}
      {needsAdmin && enabling && (
        <fieldset className="space-y-2 rounded-md border p-3" data-testid="first-admin">
          <legend className="px-1 text-sm font-medium">{t("plugins.firstAdminTitle")}</legend>
          <p className="text-xs text-muted-foreground">{t("plugins.firstAdminIntro")}</p>
          {(
            [
              ["adminLogin", "firstAdminLogin", "text", "username"],
              ["adminPassword", "firstAdminPassword", "password", "new-password"],
              ["adminPasswordConfirm", "firstAdminConfirm", "password", "new-password"],
            ] as const
          ).map(([name, label, type, autoComplete]) => (
            <div key={name} className="space-y-1">
              <Label htmlFor={`${plugin}-${name}`}>{t(`plugins.${label}`)} *</Label>
              <Input id={`${plugin}-${name}`} name={name} type={type} autoComplete={autoComplete} required {...(type === "password" ? { minLength: 12 } : {})} />
              {fieldErrors[name] && <p className="text-xs text-red-700">{fieldErrors[name]}</p>}
            </div>
          ))}
        </fieldset>
      )}
      {stepsOnly && (
        <p className="text-xs text-amber-800" data-testid="auth-steps">
          {t("plugins.bootstrapSteps")}
        </p>
      )}
      <FormFeedback state={state} />
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? t("settings.saving") : t("settings.save")}
      </Button>
    </form>
  );
}
