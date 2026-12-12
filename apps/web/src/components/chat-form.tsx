"use client";

import { useActionState } from "react";
import { createTaskAction } from "@/app/actions";
import { useCurrentUser } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldHelp, LabelWithHelp, helpId } from "@/components/field-help";
import { useT } from "@/i18n/provider";
import { can } from "@/lib/permissions";
import type { Project } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

export function ChatForm({ projects, selected }: { projects: Project[]; selected?: string | undefined }) {
  const t = useT();
  const [state, action, pending] = useActionState(createTaskAction, undefined);
  // Nur Projekte, in denen die Rolle Aufgaben anlegen darf (Entscheidung 0038); der Server prüft trotzdem.
  const me = useCurrentUser();
  const allowedProjects = projects.filter((p) => can(me, "createTask", p.id));
  if (allowedProjects.length === 0) return <NoPermission action="createTask" what={t("ga.chat.permissionWhat")} />;
  return (
    <form action={action} className="space-y-3" data-testid="chat-form">
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("projectId")}>{t("ga.chat.help.project")}</FieldHelp>}>
          <Label htmlFor="projectId">{t("ga.chat.project")}</Label>
        </LabelWithHelp>
        <NativeSelect id="projectId" name="projectId" defaultValue={allowedProjects.some((p) => p.id === selected) ? selected : allowedProjects[0]?.id} required aria-describedby={helpId("projectId")}>
          {allowedProjects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("title")}>{t("ga.chat.help.what")}</FieldHelp>}>
          <Label htmlFor="title">{t("ga.chat.what")}</Label>
        </LabelWithHelp>
        <Input id="title" name="title" required placeholder={t("ga.chat.whatPlaceholder")} aria-describedby={helpId("title")} />
      </div>
      <div className="space-y-1">
        <LabelWithHelp help={<FieldHelp id={helpId("body")}>{t("ga.chat.help.details")}</FieldHelp>}>
          <Label htmlFor="body">{t("ga.chat.details")}</Label>
        </LabelWithHelp>
        <Textarea id="body" name="body" rows={6} placeholder={t("ga.chat.detailsPlaceholder")} aria-describedby={helpId("body")} />
      </div>
      <FormFeedback state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? t("ga.chat.sending") : t("ga.chat.send")}
      </Button>
    </form>
  );
}
