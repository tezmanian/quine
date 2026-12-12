"use client";

import { useActionState } from "react";
import { removeMemberAction, setMemberRoleAction } from "@/app/actions";
import { useCan, useCurrentUser } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { NoPermission } from "@/components/no-permission";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/input";
import { useI18n } from "@/i18n/provider";
import { canEditMember, grantCeiling, memberHistoryLine, roleOptions } from "@/lib/members";
import { roleLabel } from "@/lib/permissions";
import type { MemberHistoryEntry, MemberView, ProjectRoleName } from "@/lib/types";

/** Eine Zeile: Projektrolle wählen und speichern („Standard“ entfernt den Eintrag), Eintrag entfernen. Admins sind gesperrt. */
function MemberRow({ projectId, member, actorRole }: { projectId: string; member: MemberView; actorRole: ProjectRoleName | undefined }) {
  const { t } = useI18n();
  const [state, save, pending] = useActionState(setMemberRoleAction, undefined);
  const [removeState, remove, removePending] = useActionState(removeMemberAction, undefined);
  const admin = member.globalRole === "admin";
  const editable = canEditMember(actorRole, member);
  return (
    <tr className="border-b align-top" data-testid={`member-row-${member.displayName}`}>
      <td className="py-2 pr-3">
        <span className="font-medium">{member.displayName}</span>
        {member.disabled && (
          <Badge variant="destructive" className="ml-2">
            {t("members.disabled")}
          </Badge>
        )}
      </td>
      <td className="py-2 pr-3 text-sm">{roleLabel(member.globalRole, t)}</td>
      <td className="py-2 pr-3">
        {admin ? (
          <span className="text-sm text-muted-foreground" data-testid="member-admin">
            {t("members.adminEverywhere")}
          </span>
        ) : !editable ? (
          <span className="text-sm" title={t("members.locked")} data-testid="member-locked">
            {member.projectRole === null ? t("members.default") : roleLabel(member.projectRole, t)}
          </span>
        ) : (
          <form action={save} className="flex items-center gap-2">
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="userId" value={member.userId} />
            <NativeSelect name="role" defaultValue={member.projectRole ?? ""} aria-label={t("members.roleOf", { name: member.displayName })} className="h-8 w-48">
              <option value="">{t("members.default")}</option>
              {roleOptions(actorRole).map((r) => (
                <option key={r} value={r}>
                  {roleLabel(r, t)}
                </option>
              ))}
            </NativeSelect>
            <Button type="submit" size="sm" variant="secondary" disabled={pending} data-testid="member-save">
              {t("members.save")}
            </Button>
            {member.projectRole !== null && (
              <Button type="submit" size="sm" variant="outline" formAction={remove} disabled={removePending} data-testid="member-remove">
                {t("members.remove")}
              </Button>
            )}
          </form>
        )}
        <FormFeedback state={state} />
        <FormFeedback state={removeState} />
      </td>
      <td className="py-2 text-sm" data-testid="member-effective">
        {roleLabel(member.effectiveRole, t)}
      </td>
    </tr>
  );
}

/**
 * Projekt › Einstellungen › Mitglieder (Entscheidung 0038, Baustein B): Projektrollen vergeben und entfernen, darunter der Verlauf
 * (wer, wann, von → nach). Nur mit dem Recht `manageMembers` in diesem Projekt; sonst der Hinweis. Der Server prüft jede Änderung.
 */
export function ProjectMembers({ projectId, members, history }: { projectId: string; members: MemberView[]; history: MemberHistoryEntry[] | undefined }) {
  const i18n = useI18n();
  const { t } = i18n;
  const allowed = useCan("manageMembers", projectId);
  const user = useCurrentUser();
  if (!allowed) return <NoPermission action="manageMembers" what={t("members.permissionWhat")} />;
  const actorRole = user.projects?.[projectId]?.role;
  const ceiling = grantCeiling(actorRole);
  return (
    <div className="space-y-4" data-testid="project-members">
      <p className="text-sm text-muted-foreground">{t("members.intro")}</p>
      {ceiling !== "admin" && (
        <p className="text-sm text-muted-foreground" data-testid="members-ceiling">
          {t("members.ceiling", { role: roleLabel(ceiling, t) })}
        </p>
      )}
      <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground" data-testid="members-role-help" aria-label={t("members.roleHelp.title")}>
        {(["none", "viewer", "member", "maintainer", "admin"] as const).map((r) => (
          <li key={r}>{t(`members.roleHelp.${r}`)}</li>
        ))}
      </ul>
      {members.length === 0 ? (
        <p className="text-muted-foreground" data-testid="members-empty">
          {t("members.empty")}
        </p>
      ) : (
        <table className="w-full text-sm" data-testid="members-table">
          <thead>
            <tr className="border-b text-left">
              <th className="py-2 pr-3">{t("members.colUser")}</th>
              <th className="py-2 pr-3">{t("members.colGlobal")}</th>
              <th className="py-2 pr-3">{t("members.colProject")}</th>
              <th className="py-2">{t("members.colEffective")}</th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <MemberRow key={m.userId} projectId={projectId} member={m} actorRole={actorRole} />
            ))}
          </tbody>
        </table>
      )}
      <div className="space-y-1" data-testid="members-history">
        <h3 className="text-sm font-semibold">{t("members.history.title")}</h3>
        {history === undefined ? (
          <p role="alert" className="text-sm text-red-700">
            {t("members.history.loadError")}
          </p>
        ) : history.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("members.history.empty")}</p>
        ) : (
          <ul className="list-disc pl-5 text-sm text-muted-foreground">
            {history.map((e) => (
              <li key={`${e.at}-${e.userId}`}>{memberHistoryLine(e, i18n)}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
