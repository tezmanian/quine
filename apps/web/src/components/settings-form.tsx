"use client";

import { useActionState, type ReactNode } from "react";
import { saveProjectSettingsAction, saveSettingsAction } from "@/app/actions";
import { Badge } from "@/components/ui/badge";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BOOL_OPTIONS, UNIT_LABELS, type Origin, type SettingField } from "@/lib/settings-form";
import { FormFeedback } from "./form-feedback";

export type SettingRow = SettingField & {
  /** Wert in der Einheit der Eingabe; leer = nicht gesetzt */
  value: string;
  isSet: boolean;
  /** Text zur Quelle: „in der UI gesetzt“, „wirksam beim Worker: …“ */
  origin: string;
  originKind: Origin["kind"];
  warning: string | undefined;
};

/** Wohin das Formular speichert: die globale Seite oder ein Projekt (dieselbe Komponente, Entscheidung 0021 A). */
export type SettingsTarget = { kind: "global" } | { kind: "project"; projectId: string };

const BADGES: Record<Origin["kind"], { label: string; variant: "success" | "secondary" }> = {
  ui: { label: "UI", variant: "success" },
  project: { label: "Projekt", variant: "success" },
  global: { label: "Global", variant: "secondary" },
  worker: { label: "Worker", variant: "secondary" },
  default: { label: "Standard", variant: "secondary" },
  "no-worker": { label: "unbekannt", variant: "secondary" },
};

/** Knopf im selben Formular (kein verschachteltes Formular): `reset` nennt das Feld, die Aktion setzt nur dieses zurück. */
function ResetButton({ row }: { row: SettingRow }) {
  return (
    <Button type="submit" name="reset" value={row.key} variant="ghost" size="sm" disabled={!row.isSet} formNoValidate>
      Zurücksetzen
    </Button>
  );
}

function Row({ row, fieldErrors }: { row: SettingRow; fieldErrors: Record<string, string> }) {
  const name = row.key;
  const id = `setting-${name}`;
  const unit = row.type === "int" ? UNIT_LABELS[row.unit] : "";
  const badge = BADGES[row.originKind];
  return (
    <div className="space-y-1" data-testid={`setting-${name}`}>
      <Label htmlFor={id}>{row.label}</Label>
      <div className="flex items-center gap-2">
        {row.type === "choice" ? (
          <NativeSelect id={id} name={name} defaultValue={row.value} className="max-w-60" aria-describedby={`${id}-origin`}>
            {row.options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        ) : row.type === "bool" ? (
          // Auswahl statt Kontrollkästchen: Ein ungesetztes Kästchen fehlt im FormData und „nicht gesetzt“ ließe sich nicht darstellen.
          <NativeSelect id={id} name={name} defaultValue={row.value} className="max-w-60" aria-describedby={`${id}-origin`}>
            {BOOL_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        ) : (
          <Input
            id={id}
            name={name}
            type="text"
            {...(row.type === "string" ? {} : { inputMode: "decimal" as const })}
            defaultValue={row.value}
            placeholder="nicht gesetzt"
            className={row.type === "string" ? "max-w-md" : "max-w-40"}
            aria-describedby={`${id}-origin`}
          />
        )}
        {unit !== "" && <span className="text-sm text-muted-foreground">{unit}</span>}
        <ResetButton row={row} />
      </div>
      <p id={`${id}-origin`} className="text-xs" data-testid={`origin-${name}`}>
        <Badge variant={badge.variant}>{badge.label}</Badge> {row.origin}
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

/**
 * Ein Abschnitt der Einstellungen in einem Formular. Die globale Seite und die Seite eines Projekts benutzen dieselbe Komponente;
 * `target` wählt die Server-Aktion. `children` sind weitere Felder des Abschnitts (z. B. die Projektfelder in „Allgemein“).
 */
export function SettingsForm({ sectionId, fields, target, children }: { sectionId: string; fields: SettingRow[]; target: SettingsTarget; children?: ReactNode }) {
  const [state, action, pending] = useActionState(target.kind === "global" ? saveSettingsAction : saveProjectSettingsAction, undefined);
  const fieldErrors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const global = target.kind === "global";
  const allowed = useCan(global ? "saveSettings" : "manageProjects");
  if (!allowed) return global ? <NoPermission action="saveSettings" what="das Speichern der Einstellungen" /> : <NoPermission action="manageProjects" what="das Ändern von Projekten" />;
  return (
    <form action={action} className="space-y-4" data-testid={`settings-form-${sectionId}`}>
      {target.kind === "project" && <input type="hidden" name="projectId" value={target.projectId} />}
      {children}
      {fields.map((row) => (
        <Row key={row.key} row={row} fieldErrors={fieldErrors} />
      ))}
      <FormFeedback state={state} />
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? "Wird gespeichert …" : "Speichern"}
      </Button>
    </form>
  );
}
