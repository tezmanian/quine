"use client";

import { useActionState } from "react";
import { createProjectAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import { AUTOMATIONS, automationLabel } from "@/lib/status";
import type { ProjectSettingsView } from "@/lib/types";
import { FieldHelp, LabelWithHelp, helpId } from "./field-help";
import { FormFeedback } from "./form-feedback";

function AutomationSelect({ id, name, defaultValue }: { id: string; name: string; defaultValue: string }) {
  const t = useT();
  return (
    <NativeSelect id={id} name={name} defaultValue={defaultValue} aria-describedby={helpId(id)}>
      {AUTOMATIONS.map((value) => (
        <option key={value} value={value}>
          {automationLabel(value, t)}
        </option>
      ))}
    </NativeSelect>
  );
}

/** Auswahl „Ticketsystem“: leer = keines. Ein gespeichertes Plugin, das nicht (mehr) geladen ist, bleibt wählbar, damit Speichern es nicht still entfernt. */
function TrackerSelect({ id, trackerPlugins, defaultValue }: { id: string; trackerPlugins: string[]; defaultValue: string }) {
  const t = useT();
  const options = defaultValue !== "" && !trackerPlugins.includes(defaultValue) ? [defaultValue, ...trackerPlugins] : trackerPlugins;
  return (
    <NativeSelect id={id} name="trackerPlugin" defaultValue={defaultValue} aria-describedby={helpId(id)}>
      <option value="">{t("projects.noTracker")}</option>
      {options.map((p) => (
        <option key={p} value={p}>
          {p}
        </option>
      ))}
    </NativeSelect>
  );
}

export function CreateProjectForm({ scmPlugins, trackerPlugins }: { scmPlugins: string[]; trackerPlugins: string[] }) {
  const [state, action, pending] = useActionState(createProjectAction, undefined);
  const t = useT();
  const allowed = useCan("manageProjects");
  if (!allowed) return <NoPermission action="manageProjects" what={t("projects.form.permCreate")} />;
  return (
    <form action={action} className="space-y-3" data-testid="create-project">
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("name")}>{t("projects.help.name")}</FieldHelp>}>
          <Label htmlFor="name">{t("projects.form.name")}</Label>
        </LabelWithHelp>
        <Input id="name" name="name" required placeholder={t("projects.form.namePlaceholder")} aria-describedby={helpId("name")} />
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("repoUrl")}>{t("projects.help.repoUrl")}</FieldHelp>}>
          <Label htmlFor="repoUrl">{t("projects.form.repoUrl")}</Label>
        </LabelWithHelp>
        <Input id="repoUrl" name="repoUrl" required placeholder={t("projects.form.repoUrlPlaceholder")} aria-describedby={helpId("repoUrl")} />
        <p className="text-xs text-muted-foreground">{t("projects.form.repoUrlHint")}</p>
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("scmPlugin")}>{t("projects.help.scmPlugin")}</FieldHelp>}>
          <Label htmlFor="scmPlugin">{t("projects.form.scmPlugin")}</Label>
        </LabelWithHelp>
        {scmPlugins.length > 0 ? (
          <NativeSelect id="scmPlugin" name="scmPlugin" defaultValue={scmPlugins[0]} aria-describedby={helpId("scmPlugin")}>
            {scmPlugins.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </NativeSelect>
        ) : (
          <Input id="scmPlugin" name="scmPlugin" required placeholder="@quine/plugin-scm-github" aria-describedby={helpId("scmPlugin")} />
        )}
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("automation")}>{t("projects.help.automation")}</FieldHelp>}>
          <Label htmlFor="automation">{t("projects.level")}</Label>
        </LabelWithHelp>
        <AutomationSelect id="automation" name="automation" defaultValue="suggest" />
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("trackerPlugin")}>{t("projects.help.trackerPlugin")}</FieldHelp>}>
          <Label htmlFor="trackerPlugin">{t("projects.ticketSystem")}</Label>
        </LabelWithHelp>
        <TrackerSelect id="trackerPlugin" trackerPlugins={trackerPlugins} defaultValue="" />
        <p className="text-xs text-muted-foreground">{t("projects.form.trackerHint")}</p>
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("intakeLabel")}>{t("projects.help.intakeLabel")}</FieldHelp>}>
          <Label htmlFor="intakeLabel">{t("projects.form.intakeLabel")}</Label>
        </LabelWithHelp>
        <Input id="intakeLabel" name="intakeLabel" defaultValue="quine" aria-describedby={helpId("intakeLabel")} />
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("maxParallelRuns")}>{t("projects.parallelRunsHelp")}</FieldHelp>}>
          <Label htmlFor="maxParallelRuns">{t("projects.parallelRuns")}</Label>
        </LabelWithHelp>
        <Input id="maxParallelRuns" name="maxParallelRuns" type="number" min={1} max={100} defaultValue={2} aria-describedby={helpId("maxParallelRuns")} />
      </div>
      <FormFeedback state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? t("projects.form.creating") : t("projects.create")}
      </Button>
    </form>
  );
}

/**
 * Projektfelder im Abschnitt „Allgemein“ der Einstellungen eines Projekts. Sie stehen in der Datenbank, nicht in der
 * Datei der Einstellungen; für den Menschen gibt es einen Ort (Entscheidung 0021, Punkt 3). Wird innerhalb von `SettingsForm` gerendert.
 */
export function ProjectGeneralFields({ project, trackerPlugins }: { project: ProjectSettingsView["project"]; trackerPlugins: string[] }) {
  const t = useT();
  return (
    <div className="grid gap-3 sm:grid-cols-2" data-testid="project-general">
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("project-name")}>{t("projects.help.name")}</FieldHelp>}>
          <Label htmlFor="project-name">{t("projects.form.name")}</Label>
        </LabelWithHelp>
        <Input id="project-name" name="name" required defaultValue={project.name} aria-describedby={helpId("project-name")} />
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("project-automation")}>{t("projects.help.automation")}</FieldHelp>}>
          <Label htmlFor="project-automation">{t("projects.level")}</Label>
        </LabelWithHelp>
        <AutomationSelect id="project-automation" name="automation" defaultValue={project.automation} />
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("project-max")}>{t("projects.parallelRunsHelp")}</FieldHelp>}>
          <Label htmlFor="project-max">{t("projects.parallelRuns")}</Label>
        </LabelWithHelp>
        <Input id="project-max" name="maxParallelRuns" type="number" min={1} max={100} defaultValue={project.maxParallelRuns} aria-describedby={helpId("project-max")} />
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("project-label")}>{t("projects.help.intakeLabel")}</FieldHelp>}>
          <Label htmlFor="project-label">{t("projects.form.intakeLabel")}</Label>
        </LabelWithHelp>
        <Input id="project-label" name="intakeLabel" required defaultValue={project.intakeLabel} aria-describedby={helpId("project-label")} />
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("project-tracker")}>{t("projects.help.trackerPlugin")}</FieldHelp>}>
          <Label htmlFor="project-tracker">{t("projects.ticketSystem")}</Label>
        </LabelWithHelp>
        <TrackerSelect id="project-tracker" trackerPlugins={trackerPlugins} defaultValue={project.trackerPlugin ?? ""} />
      </div>
    </div>
  );
}
