"use client";

import { useActionState } from "react";
import { createTaskAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n/provider";
import type { Project } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

export function ChatForm({ projects, selected }: { projects: Project[]; selected?: string | undefined }) {
  const t = useT();
  const [state, action, pending] = useActionState(createTaskAction, undefined);
  const allowed = useCan("createTask");
  if (!allowed) return <NoPermission action="createTask" what={t("ga.chat.permissionWhat")} />;
  return (
    <form action={action} className="space-y-3" data-testid="chat-form">
      <div className="space-y-1">
        <Label htmlFor="projectId">{t("ga.chat.project")}</Label>
        <NativeSelect id="projectId" name="projectId" defaultValue={selected ?? projects[0]?.id} required>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor="title">{t("ga.chat.what")}</Label>
        <Input id="title" name="title" required placeholder={t("ga.chat.whatPlaceholder")} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="body">{t("ga.chat.details")}</Label>
        <Textarea id="body" name="body" rows={6} placeholder={t("ga.chat.detailsPlaceholder")} />
      </div>
      <FormFeedback state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? t("ga.chat.sending") : t("ga.chat.send")}
      </Button>
    </form>
  );
}
