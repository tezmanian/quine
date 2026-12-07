"use client";

import { useActionState } from "react";
import { createTaskAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Project } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

export function ChatForm({ projects, selected }: { projects: Project[]; selected?: string | undefined }) {
  const [state, action, pending] = useActionState(createTaskAction, undefined);
  const allowed = useCan("createTask");
  if (!allowed) return <NoPermission action="createTask" what="das Senden von Aufgaben" />;
  return (
    <form action={action} className="space-y-3" data-testid="chat-form">
      <div className="space-y-1">
        <Label htmlFor="projectId">Projekt</Label>
        <NativeSelect id="projectId" name="projectId" defaultValue={selected ?? projects[0]?.id} required>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor="title">Was soll gemacht werden?</Label>
        <Input id="title" name="title" required placeholder="Kurz: z. B. Login mit E-Mail einbauen" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="body">Einzelheiten (optional)</Label>
        <Textarea id="body" name="body" rows={6} placeholder="Was ist wichtig? Was soll nicht angefasst werden?" />
      </div>
      <FormFeedback state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? "Wird gesendet …" : "Aufgabe senden"}
      </Button>
    </form>
  );
}
