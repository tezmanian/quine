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
import { FormFeedback } from "./form-feedback";

function AutomationSelect({ id, name, defaultValue }: { id: string; name: string; defaultValue: string }) {
  const t = useT();
  return (
    <NativeSelect id={id} name={name} defaultValue={defaultValue}>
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
    <NativeSelect id={id} name="trackerPlugin" defaultValue={defaultValue}>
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
        <Label htmlFor="name">{t("projects.form.name")}</Label>
        <Input id="name" name="name" required placeholder={t("projects.form.namePlaceholder")} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="repoUrl">{t("projects.form.repoUrl")}</Label>
        <Input id="repoUrl" name="repoUrl" required placeholder={t("projects.form.repoUrlPlaceholder")} />
        <p className="text-xs text-muted-foreground">{t("projects.form.repoUrlHint")}</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="scmPlugin">{t("projects.form.scmPlugin")}</Label>
        {scmPlugins.length > 0 ? (
          <NativeSelect id="scmPlugin" name="scmPlugin" defaultValue={scmPlugins[0]}>
            {scmPlugins.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </NativeSelect>
        ) : (
          <Input id="scmPlugin" name="scmPlugin" required placeholder="@quine/plugin-scm-github" />
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor="automation">{t("projects.level")}</Label>
        <AutomationSelect id="automation" name="automation" defaultValue="suggest" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="trackerPlugin">{t("projects.ticketSystem")}</Label>
        <TrackerSelect id="trackerPlugin" trackerPlugins={trackerPlugins} defaultValue="" />
        <p className="text-xs text-muted-foreground">{t("projects.form.trackerHint")}</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="intakeLabel">{t("projects.form.intakeLabel")}</Label>
        <Input id="intakeLabel" name="intakeLabel" defaultValue="quine" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="maxParallelRuns">{t("projects.parallelRuns")}</Label>
        <Input id="maxParallelRuns" name="maxParallelRuns" type="number" min={1} max={100} defaultValue={2} aria-describedby="maxParallelRuns-help" />
        <p id="maxParallelRuns-help" className="text-xs text-muted-foreground" data-testid="parallel-runs-help">
          {t("projects.parallelRunsHelp")}
        </p>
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
        <Label htmlFor="project-name">{t("projects.form.name")}</Label>
        <Input id="project-name" name="name" required defaultValue={project.name} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="project-automation">{t("projects.level")}</Label>
        <AutomationSelect id="project-automation" name="automation" defaultValue={project.automation} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="project-max">{t("projects.parallelRuns")}</Label>
        <Input id="project-max" name="maxParallelRuns" type="number" min={1} max={100} defaultValue={project.maxParallelRuns} aria-describedby="project-max-help" />
        <p id="project-max-help" className="text-xs text-muted-foreground" data-testid="parallel-runs-help">
          {t("projects.parallelRunsHelp")}
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="project-label">{t("projects.form.intakeLabel")}</Label>
        <Input id="project-label" name="intakeLabel" required defaultValue={project.intakeLabel} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="project-tracker">{t("projects.ticketSystem")}</Label>
        <TrackerSelect id="project-tracker" trackerPlugins={trackerPlugins} defaultValue={project.trackerPlugin ?? ""} />
      </div>
    </div>
  );
}
