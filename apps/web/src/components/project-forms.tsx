"use client";

import { useActionState } from "react";
import { createProjectAction, updateProjectAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AUTOMATION_LABELS } from "@/lib/status";
import type { Project } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

function AutomationSelect({ id, name, defaultValue }: { id: string; name: string; defaultValue: string }) {
  return (
    <NativeSelect id={id} name={name} defaultValue={defaultValue}>
      {Object.entries(AUTOMATION_LABELS).map(([value, label]) => (
        <option key={value} value={value}>
          {label}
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

export function EditProjectForm({ project, trackerPlugins }: { project: Project; trackerPlugins: string[] }) {
  const [state, action, pending] = useActionState(updateProjectAction, undefined);
  if (!useCan("manageProjects")) return null; // Hinweis steht schon beim Anlegen
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2" data-testid={`edit-project-${project.name}`}>
      <input type="hidden" name="id" value={project.id} />
      <div className="space-y-1">
        <Label htmlFor={`name-${project.id}`}>Name</Label>
        <Input id={`name-${project.id}`} name="name" required defaultValue={project.name} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`automation-${project.id}`}>Stufe</Label>
        <AutomationSelect id={`automation-${project.id}`} name="automation" defaultValue={project.automation} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`max-${project.id}`}>Parallele Läufe</Label>
        <Input id={`max-${project.id}`} name="maxParallelRuns" type="number" min={1} max={100} defaultValue={project.maxParallelRuns} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`label-${project.id}`}>Label für Tickets</Label>
        <Input id={`label-${project.id}`} name="intakeLabel" required defaultValue={project.intakeLabel} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`tracker-${project.id}`}>Ticketsystem</Label>
        <TrackerSelect id={`tracker-${project.id}`} trackerPlugins={trackerPlugins} defaultValue={project.trackerPlugin ?? ""} />
      </div>
      <div className="space-y-2 sm:col-span-2">
        <FormFeedback state={state} />
        <Button type="submit" size="sm" variant="secondary" disabled={pending}>
          {pending ? "Wird gespeichert …" : "Speichern"}
        </Button>
      </div>
    </form>
  );
}
