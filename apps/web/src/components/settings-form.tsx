"use client";

import { useActionState, type ReactNode } from "react";
import { saveProjectSettingsAction, saveSettingsAction } from "@/app/actions";
import { Badge } from "@/components/ui/badge";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { SectionCard, SettingsLayout } from "@/components/settings-layout";
import type { NavSection } from "@/components/section-nav";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BOOL_OPTIONS, UNIT_LABELS, canReset, sourceChip, type Origin, type SettingField } from "@/lib/settings-form";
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

/** Knopf im selben Formular (kein verschachteltes Formular): `reset` nennt das Feld, die Aktion wertet es vor allen anderen Feldern aus. */
function ResetButton({ row }: { row: SettingRow }) {
  return (
    <Button type="submit" name="reset" value={row.key} variant="ghost" size="sm" formNoValidate>
      Zurücksetzen
    </Button>
  );
}

function Row({ row, fieldErrors }: { row: SettingRow; fieldErrors: Record<string, string> }) {
  const name = row.key;
  const id = `setting-${name}`;
  const unit = row.type === "int" ? UNIT_LABELS[row.unit] : "";
  const chip = sourceChip(row.originKind);
  const options = row.type === "choice" ? row.options : BOOL_OPTIONS;
  return (
    <div className="grid gap-2 py-4 sm:grid-cols-[1fr_minmax(0,22rem)] sm:gap-6" data-testid={`setting-${name}`}>
      <div className="space-y-1">
        <Label htmlFor={id} className="font-semibold">
          {row.label}
        </Label>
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
      </div>
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          {row.type === "choice" || row.type === "bool" ? (
            // Auswahl auch für Schalter: Ein ungesetztes Kästchen fehlt im FormData und „nicht gesetzt“ ließe sich nicht darstellen.
            <NativeSelect id={id} name={name} defaultValue={row.value} aria-describedby={`${id}-origin`}>
              {options.map((option) => (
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
              className={row.type === "string" ? "" : "max-w-40"}
              aria-describedby={`${id}-origin`}
            />
          )}
          {unit !== "" && <span className="text-sm text-muted-foreground">{unit}</span>}
        </div>
        <p id={`${id}-origin`} className="flex flex-wrap items-center gap-1 text-xs" data-testid={`origin-${name}`}>
          <Badge variant={chip.tone === "blue" ? "info" : "secondary"}>{chip.label}</Badge> {row.origin}
          {canReset(row.originKind) && <ResetButton row={row} />}
        </p>
        {fieldErrors[name] && <p className="text-xs text-red-700">{fieldErrors[name]}</p>}
      </div>
    </div>
  );
}

export interface FormSection {
  id: string;
  title: string;
  description?: string;
  rows: SettingRow[];
  /** weitere Felder vor den Registerwerten (z. B. die Projektfelder in „Allgemein“) */
  extra?: ReactNode;
}

/**
 * Die Einstellungen einer Seite in einem Formular mit Abschnittsnavigation und einer Karte je Abschnitt, ein „Speichern“ am Ende.
 * Die globale Seite und die Seite eines Projekts benutzen dieselbe Komponente; `target` wählt die Server-Aktion. `after` sind
 * Karten ohne Formular (z. B. die Worker), `afterNav` ihre Einträge in der Abschnittsnavigation.
 */
export function SettingsForm({ sections, target, after, afterNav = [] }: { sections: FormSection[]; target: SettingsTarget; after?: ReactNode; afterNav?: NavSection[] }) {
  const [state, action, pending] = useActionState(target.kind === "global" ? saveSettingsAction : saveProjectSettingsAction, undefined);
  const fieldErrors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const global = target.kind === "global";
  const allowed = useCan(global ? "saveSettings" : "manageProjects");
  const nav = [...sections.map((s) => ({ id: s.id, title: s.title })), ...afterNav];
  return (
    <SettingsLayout sections={nav}>
      {!allowed ? (
        global ? <NoPermission action="saveSettings" what="das Speichern der Einstellungen" /> : <NoPermission action="manageProjects" what="das Ändern von Projekten" />
      ) : (
        <form action={action} className="space-y-6" data-testid="settings-form">
          {target.kind === "project" && <input type="hidden" name="projectId" value={target.projectId} />}
          {sections.map((section) => (
            <SectionCard key={section.id} id={section.id} title={section.title} description={section.description}>
              {section.extra}
              {section.rows.map((row) => (
                <Row key={row.key} row={row} fieldErrors={fieldErrors} />
              ))}
            </SectionCard>
          ))}
          <FormFeedback state={state} />
          <div className="flex items-center gap-4">
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? "Wird gespeichert …" : "Speichern"}
            </Button>
            <p className="text-sm text-muted-foreground" data-testid="settings-save-hint">
              Neue Werte gelten ab dem nächsten Lauf, ohne Neustart.
            </p>
          </div>
        </form>
      )}
      {after}
    </SettingsLayout>
  );
}
