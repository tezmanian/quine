"use client";

import { useActionState } from "react";
import { saveSettingsAction } from "@/app/actions";
import { Badge } from "@/components/ui/badge";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { UNIT_LABELS, projectFieldName, type SettingField, type SettingsSection } from "@/lib/settings-form";
import { FormFeedback } from "./form-feedback";

export type SettingRow = SettingField & {
  scope: "global" | "project";
  projectId?: string;
  /** Wert in der Einheit der Eingabe; leer = in der UI nicht gesetzt */
  value: string;
  isSet: boolean;
  /** Text zur Quelle: „in der UI gesetzt“, „wirksam beim Worker: …“ */
  origin: string;
  originKind: "ui" | "worker" | "default" | "no-worker";
  warning: string | undefined;
};

/** Knopf im selben Formular (kein verschachteltes Formular): `reset` nennt das Feld, `saveSettingsAction` setzt nur dieses zurück. */
function ResetButton({ row, name }: { row: SettingRow; name: string }) {
  return (
    <Button type="submit" name="reset" value={name} variant="ghost" size="sm" disabled={!row.isSet} formNoValidate>
      Zurücksetzen
    </Button>
  );
}

function Row({ row, fieldErrors }: { row: SettingRow; fieldErrors: Record<string, string> }) {
  const name = row.scope === "project" && row.projectId !== undefined ? projectFieldName(row.projectId, row.key) : row.key;
  const id = `setting-${name}`;
  const unit = UNIT_LABELS[row.unit];
  return (
    <div className="space-y-1" data-testid={`setting-${name}`}>
      <Label htmlFor={id}>{row.label}</Label>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          name={name}
          type="text"
          inputMode="decimal"
          defaultValue={row.value}
          placeholder="nicht gesetzt"
          className="max-w-40"
          aria-describedby={`${id}-origin`}
        />
        {unit !== "" && <span className="text-sm text-muted-foreground">{unit}</span>}
        <ResetButton row={row} name={name} />
      </div>
      <p id={`${id}-origin`} className="text-xs" data-testid={`origin-${name}`}>
        <Badge variant={row.originKind === "ui" ? "success" : "secondary"}>{row.originKind === "ui" ? "UI" : row.originKind === "worker" ? "Worker" : row.originKind === "default" ? "Standard" : "unbekannt"}</Badge>{" "}
        {row.origin}
      </p>
      <p className="text-xs text-muted-foreground">{row.description}</p>
      {row.notYetEffective && (
        <p className="text-xs text-amber-800" data-testid={`not-effective-${name}`}>
          {row.notYetEffective}
        </p>
      )}
      {row.warning && (
        <p className="text-xs text-amber-800" data-testid={`warning-${name}`}>
          {row.warning}
        </p>
      )}
      {fieldErrors[name] && <p className="text-xs text-red-700">{fieldErrors[name]}</p>}
    </div>
  );
}

/** Ein Abschnitt der Einstellungen: globale Werte und (falls vorgesehen) Werte je Projekt in einem Formular. */
export function SettingsForm({ section, fields, projectFields }: { section: SettingsSection; fields: SettingRow[]; projectFields: SettingRow[] }) {
  const [state, action, pending] = useActionState(saveSettingsAction, undefined);
  const fieldErrors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const allowed = useCan("saveSettings");
  if (!allowed) return <NoPermission action="saveSettings" what="das Speichern der Einstellungen" />;
  return (
    <div className="space-y-4">
      <form action={action} className="space-y-4" data-testid={`settings-form-${section.id}`}>
        {fields.map((row) => (
          <Row key={row.key} row={row} fieldErrors={fieldErrors} />
        ))}
        {projectFields.length > 0 && (
          <div className="space-y-4 border-t pt-4" data-testid={`settings-projects-${section.id}`}>
            <h3 className="text-sm font-medium">Je Projekt</h3>
            {projectFields.map((row) => (
              <Row key={`${row.projectId}:${row.key}`} row={row} fieldErrors={fieldErrors} />
            ))}
          </div>
        )}
        <FormFeedback state={state} />
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? "Wird gespeichert …" : "Speichern"}
        </Button>
      </form>
    </div>
  );
}
