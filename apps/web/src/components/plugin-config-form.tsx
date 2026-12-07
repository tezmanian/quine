"use client";

import { useActionState } from "react";
import { savePluginConfigAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toInputValue, type FormField } from "@/lib/config-form";
import { FormFeedback } from "./form-feedback";

/** Formular aus dem `configSchema` eines Plugins. Das Schema liefert die Seite; gespeichert und geprüft wird auf dem Server. */
export function PluginConfigForm({ plugin, fields, values }: { plugin: string; fields: FormField[]; values: Record<string, unknown> }) {
  const [state, action, pending] = useActionState(savePluginConfigAction, undefined);
  const fieldErrors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const allowed = useCan("configurePlugins");
  if (!allowed) return <NoPermission action="configurePlugins" what="die Plugin-Konfiguration" />;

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
                <input id={id} name={field.key} type="checkbox" defaultChecked={initial === "true"} className="size-4" />
                <span className="text-sm">{field.description ?? "an"}</span>
              </div>
            ) : field.kind === "enum" ? (
              <NativeSelect id={id} name={field.key} defaultValue={initial}>
                {!field.required && <option value="">(Standard)</option>}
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
                placeholder={field.default === undefined ? "" : `Standard: ${String(field.default)}`}
              />
            )}
            {field.kind === "list" && <p className="text-xs text-muted-foreground">Ein Eintrag je Zeile.</p>}
            {field.description && field.kind !== "boolean" && <p className="text-xs text-muted-foreground">{field.description}</p>}
            {fieldErrors[field.key] && <p className="text-xs text-red-700">{fieldErrors[field.key]}</p>}
          </div>
        );
      })}
      <FormFeedback state={state} />
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? "Wird gespeichert …" : "Speichern"}
      </Button>
    </form>
  );
}
