"use client";

import { useActionState, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { previewBranchAction, saveProjectSettingsAction, saveSettingsAction } from "@/app/actions";
import { Badge } from "@/components/ui/badge";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { SectionCard, SettingsLayout } from "@/components/settings-layout";
import type { NavSection } from "@/components/section-nav";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldHelp, LabelWithHelp, helpId, splitDescription } from "@/components/field-help";
import { useT } from "@/i18n/provider";
import { appliedFormVersion, canReset, settingsVersion, unitLabel, sourceChip, type Origin, type SettingField } from "@/lib/settings-form";
import { WorkerPicker } from "./worker-picker";
import { TriSwitch } from "./tri-switch";
import { FormFeedback } from "./form-feedback";
import { PlanningLimit } from "./planning-limit";

export type SettingRow = SettingField & {
  /** Wert in der Einheit der Eingabe; leer = nicht gesetzt */
  value: string;
  isSet: boolean;
  /** Text zur Quelle: „in der UI gesetzt“, „wirksam beim Worker: …“ */
  origin: string;
  originKind: Origin["kind"];
  warning: string | undefined;
  /** Weitere Anzeige unter der Beschreibung (z. B. Rahmen, Repo-Teil und Verlauf der Prompts) */
  below?: ReactNode;
  /** Hinweiszeile unter der Beschreibung (z. B. der Messaging-Endpunkt von Teams) */
  note?: string;
  /** Bei `format: "worker-list"`: Kennungen der gemeldeten Worker für die Auswahl */
  knownWorkers?: string[];
};

/** Mehrzeiliges Textfeld mit Zeichenzähler (die Grenze prüft der Server nochmals) */
function MultilineInput({ id, name, defaultValue, maxLength }: { id: string; name: string; defaultValue: string; maxLength: number }) {
  const t = useT();
  const [length, setLength] = useState(defaultValue.length);
  return (
    <div className="w-full space-y-1">
      <Textarea
        id={id}
        name={name}
        rows={8}
        defaultValue={defaultValue}
        placeholder={t("settings.notSet")}
        maxLength={maxLength}
        onChange={(e) => setLength(e.target.value.length)}
        aria-describedby={`${id}-origin ${id}-count`}
        className="font-mono text-xs"
      />
      <p id={`${id}-count`} className="text-right text-xs text-muted-foreground" data-testid={`count-${name}`}>
        {t("settings.charCount", { count: length, max: maxLength })}
      </p>
    </div>
  );
}

/** Zeit nach der letzten Eingabe, bis die Vorschau angefragt wird */
export const PREVIEW_DELAY_MS = 400;

/** Textfeld der Branch-Vorlage mit entprellter Vorschau (Beispiel-Ticket, Auswertung auf dem Server) und Fehleranzeige */
function TemplateInput({ id, name, defaultValue, describedBy, projectId }: { id: string; name: string; defaultValue: string; describedBy: string; projectId: string | undefined }) {
  const t = useT();
  const [value, setValue] = useState(defaultValue);
  const [preview, setPreview] = useState<{ ok: boolean; text: string } | undefined>(undefined);
  useEffect(() => {
    if (projectId === undefined) return;
    let current = true;
    const timer = setTimeout(() => {
      // Leer = Standard: der Server rechnet mit dem Standard-Template
      void previewBranchAction(projectId, value.trim() === "" ? "{{ task.id }}" : value).then((r) => {
        if (current) setPreview(r.ok ? { ok: true, text: r.branch ?? "" } : { ok: false, text: r.error ?? "" });
      });
    }, PREVIEW_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [value, projectId]);
  return (
    <div className="w-full space-y-1">
      <Input id={id} name={name} type="text" defaultValue={defaultValue} placeholder={t("settings.notSet")} onChange={(e) => setValue(e.target.value)} aria-describedby={describedBy} className="font-mono text-xs" />
      {preview && (
        <p className={`text-xs ${preview.ok ? "text-muted-foreground" : "text-red-700"}`} data-testid={`branch-preview-${name}`} role={preview.ok ? undefined : "alert"}>
          {preview.ok ? t("settings.branchPreview.example", { branch: preview.text }) : t("settings.branchPreview.error", { error: preview.text })}
        </p>
      )}
    </div>
  );
}

/** Wohin das Formular speichert: die globale Seite oder ein Projekt (dieselbe Komponente, Entscheidung 0021 A). */
export type SettingsTarget = { kind: "global" } | { kind: "project"; projectId: string };

/** Knopf im selben Formular (kein verschachteltes Formular): `reset` nennt das Feld, die Aktion wertet es vor allen anderen Feldern aus. */
function ResetButton({ row }: { row: SettingRow }) {
  const t = useT();
  return (
    <Button type="submit" name="reset" value={row.key} variant="ghost" size="sm" formNoValidate>
      {t("settings.reset")}
    </Button>
  );
}

function Row({ row, fieldErrors, projectId }: { row: SettingRow; fieldErrors: Record<string, string>; projectId?: string | undefined }) {
  const t = useT();
  const name = row.key;
  const id = `setting-${name}`;
  const unit = row.type === "int" ? unitLabel(row.unit, t) : "";
  const chip = sourceChip(row.originKind, t);
  const description = splitDescription(row.description);
  const describedBy = description.rest !== "" ? `${id}-origin ${helpId(id)}` : `${id}-origin`;
  return (
    <div className="grid gap-2 py-4 sm:grid-cols-[1fr_minmax(0,22rem)] sm:gap-6" data-testid={`setting-${name}`}>
      <div className="space-y-1">
        <LabelWithHelp help={description.rest !== "" ? <FieldHelp id={helpId(id)}>{description.rest}</FieldHelp> : null}>
          <Label htmlFor={id} className="font-semibold">
            {row.label}
          </Label>
        </LabelWithHelp>
        <p className="text-xs text-muted-foreground" data-testid={`description-${name}`}>{description.first}</p>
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
        {row.note !== undefined && (
          <p className="break-all text-xs font-medium" data-testid={`note-${name}`}>
            {row.note}
          </p>
        )}
        {row.below}
      </div>
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          {row.type === "bool" ? (
            <TriSwitch id={id} name={name} label={row.label} defaultValue={row.value} describedBy={describedBy} />
          ) : row.type === "choice" ? (
            <NativeSelect id={id} name={name} defaultValue={row.value} aria-describedby={describedBy}>
              {row.options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </NativeSelect>
          ) : row.type === "string" && row.format === "worker-list" ? (
            <WorkerPicker id={id} name={name} defaultValue={row.value} known={row.knownWorkers ?? []} />
          ) : row.type === "string" && row.format === "liquid-template" ? (
            <TemplateInput id={id} name={name} defaultValue={row.value} describedBy={describedBy} projectId={projectId} />
          ) : row.type === "string" && row.multiline ? (
            <MultilineInput id={id} name={name} defaultValue={row.value} maxLength={row.maxLength} />
          ) : (
            <Input
              id={id}
              name={name}
              type="text"
              {...(row.type === "string" ? {} : { inputMode: "decimal" as const })}
              defaultValue={row.value}
              placeholder={t("settings.notSet")}
              className={row.type === "string" ? "" : "max-w-40"}
              aria-describedby={describedBy}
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
export function SettingsForm({ sections, target, after, afterNav = [], version }: { sections: FormSection[]; target: SettingsTarget; after?: ReactNode; afterNav?: NavSection[]; version?: unknown }) {
  const t = useT();
  const [state, action, pending] = useActionState(target.kind === "global" ? saveSettingsAction : saveProjectSettingsAction, undefined);
  const fieldErrors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const global = target.kind === "global";
  const allowed = useCan(global ? "saveSettings" : "manageProjects", target.kind === "project" ? target.projectId : undefined);
  const nav = [...sections.map((s) => ({ id: s.id, title: s.title })), ...afterNav];
  // Neuaufbau nur ohne Eingabe seit dem letzten Absenden: sonst überschreibt eine verspätete Server-Antwort (revalidatePath,
  // Live-Refresh) die Eingabe. Der Merker ist ein Ref (kein Rendern nötig), die angezeigte Version ein State.
  const dirty = useRef(false);
  const incoming = settingsVersion(sections, version);
  const [applied, setApplied] = useState(incoming);
  const shown = appliedFormVersion(applied, incoming, dirty.current);
  if (shown !== applied) setApplied(shown);
  const markDirty = () => {
    dirty.current = true;
  };
  // React setzt das Formular nach der Aktion auf defaultValue zurück; das würde Eingaben nach dem Absenden verwerfen.
  const onReset = (e: FormEvent<HTMLFormElement>) => {
    if (dirty.current) e.preventDefault();
  };
  return (
    <SettingsLayout sections={nav}>
      {!allowed ? (
        global ? <NoPermission action="saveSettings" what={t("settings.permission.save")} /> : <NoPermission action="manageProjects" what={t("settings.permission.project")} />
      ) : (
        <form
          key={shown}
          action={action}
          onInput={markDirty}
          onChange={markDirty}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('button[type="button"]')) markDirty();
          }}
          onSubmit={() => {
            dirty.current = false;
          }}
          onReset={onReset} className="space-y-6" data-testid="settings-form">
          {target.kind === "project" && <input type="hidden" name="projectId" value={target.projectId} />}
          {sections.map((section) => (
            <SectionCard key={section.id} id={section.id} title={section.title} description={section.description}>
              {section.extra}
              {section.id === "planning" && <PlanningLimit critics={section.rows.find((r) => r.key === "planning.critics")?.value ?? ""} maxRounds={section.rows.find((r) => r.key === "planning.maxRounds")?.value ?? ""} />}
              {section.rows.map((row) => (
                <Row key={row.key} row={row} fieldErrors={fieldErrors} projectId={target.kind === "project" ? target.projectId : undefined} />
              ))}
            </SectionCard>
          ))}
          <FormFeedback state={state} />
          <div className="flex items-center gap-4">
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? t("settings.saving") : t("settings.save")}
            </Button>
            <p className="text-sm text-muted-foreground" data-testid="settings-save-hint">
              {t("settings.saveHint")}
            </p>
          </div>
        </form>
      )}
      {after}
    </SettingsLayout>
  );
}
