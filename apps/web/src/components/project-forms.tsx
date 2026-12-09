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
  const options = defaultValue !== "" && !trackerPlugins.includes(defaultValue) ? [defaultValue, ...trackerPlugins] : trackerPlugins;
  return (
    <NativeSelect id={id} name="trackerPlugin" defaultValue={defaultValue}>
      <option value="">keines</option>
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
  const allowed = useCan("manageProjects");
  if (!allowed) return <NoPermission action="manageProjects" what="das Anlegen von Projekten" />;
  return (
    <form action={action} className="space-y-3" data-testid="create-project">
      <div className="space-y-1">
        <Label htmlFor="name">Name</Label>
        <Input id="name" name="name" required placeholder="Mein Projekt" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="repoUrl">Adresse des Repos</Label>
        <Input id="repoUrl" name="repoUrl" required placeholder="https://github.com/besitzer/repo" />
        <p className="text-xs text-muted-foreground">Der Server prüft die Adresse gegen die Hosts des Repo-Plugins.</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="scmPlugin">Repo-Plugin</Label>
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
        <Label htmlFor="automation">Stufe</Label>
        <AutomationSelect id="automation" name="automation" defaultValue="suggest" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="trackerPlugin">Ticketsystem</Label>
        <TrackerSelect id="trackerPlugin" trackerPlugins={trackerPlugins} defaultValue="" />
        <p className="text-xs text-muted-foreground">Issues mit dem Label werden alle paar Minuten als Aufgaben übernommen.</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="intakeLabel">Label für Tickets</Label>
        <Input id="intakeLabel" name="intakeLabel" defaultValue="quine" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="maxParallelRuns">Parallele Läufe</Label>
        <Input id="maxParallelRuns" name="maxParallelRuns" type="number" min={1} max={100} defaultValue={2} />
      </div>
      <FormFeedback state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? "Wird angelegt …" : "Projekt anlegen"}
      </Button>
    </form>
  );
}

/**
 * Projektfelder im Abschnitt „Allgemein“ der Einstellungen eines Projekts. Sie stehen in der Datenbank, nicht in der
 * Datei der Einstellungen; für den Menschen gibt es einen Ort (Entscheidung 0021, Punkt 3). Wird innerhalb von `SettingsForm` gerendert.
 */
export function ProjectGeneralFields({ project, trackerPlugins }: { project: ProjectSettingsView["project"]; trackerPlugins: string[] }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2" data-testid="project-general">
      <div className="space-y-1">
        <Label htmlFor="project-name">Name</Label>
        <Input id="project-name" name="name" required defaultValue={project.name} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="project-automation">Stufe</Label>
        <AutomationSelect id="project-automation" name="automation" defaultValue={project.automation} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="project-max">Parallele Läufe</Label>
        <Input id="project-max" name="maxParallelRuns" type="number" min={1} max={100} defaultValue={project.maxParallelRuns} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="project-label">Label für Tickets</Label>
        <Input id="project-label" name="intakeLabel" required defaultValue={project.intakeLabel} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="project-tracker">Ticketsystem</Label>
        <TrackerSelect id="project-tracker" trackerPlugins={trackerPlugins} defaultValue={project.trackerPlugin ?? ""} />
      </div>
    </div>
  );
}
