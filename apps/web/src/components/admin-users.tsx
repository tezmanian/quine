"use client";

import { useActionState } from "react";
import { resetPasswordAction, updateUserAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/i18n/provider";
import { roleLabel } from "@/lib/permissions";
import type { UserRoleName, UserView } from "@/lib/types";
import { FormFeedback } from "./form-feedback";
import { OneTimePassword } from "./one-time-password";
import { initials } from "./user-menu";

const ROLES: UserRoleName[] = ["viewer", "member", "maintainer", "admin"];

/** Eine Zeile der Benutzerverwaltung: Rolle ändern, sperren/entsperren (mit Bestätigung). Der Server schützt den letzten Admin. */
export function UserRow({ user, own }: { user: UserView; own: boolean }) {
  const { t, format } = useI18n();
  const [state, action, pending] = useActionState(updateUserAction, undefined);
  const [resetState, resetAction, resetPending] = useActionState(resetPasswordAction, undefined);
  const local = user.identities.find((i) => i.provider === "local");
  const avatar = user.identities.find((i) => i.avatarUrl)?.avatarUrl;
  const confirmOwn = (what: string): boolean => !own || window.confirm(t("admin.users.confirmOwn", { what }));
  return (
    <tr className="border-b align-top" data-testid={`user-row-${user.displayName}`} aria-current={own ? "true" : undefined}>
      <td className="py-2 pr-3">
        <span className="flex items-center gap-2">
          {avatar ? (
            // eslint-disable-next-line @next/next/no-img-element -- fremder Host, ohne Referrer
            <img src={avatar} alt={t("admin.users.avatarOf", { name: user.displayName })} width={24} height={24} referrerPolicy="no-referrer" className="h-6 w-6 rounded-full" />
          ) : (
            <span aria-hidden="true" className="flex h-6 w-6 items-center justify-center rounded-full bg-muted text-xs">
              {initials(user.displayName)}
            </span>
          )}
          <span className="font-medium">{user.displayName}</span>
          {own && <Badge variant="secondary">{t("admin.users.you")}</Badge>}
        </span>
      </td>
      <td className="py-2 pr-3 text-sm text-muted-foreground">
        {user.identities.length === 0 ? "–" : user.identities.map((i) => `${i.provider}${i.login ? `: ${i.login}` : ""}`).join(", ")}
      </td>
      <td className="py-2 pr-3">
        <form
          action={action}
          className="flex items-center gap-2"
          onSubmit={(event) => {
            if (!confirmOwn(t("admin.users.ownRoleWarning"))) event.preventDefault();
          }}
        >
          <input type="hidden" name="id" value={user.id} />
          <NativeSelect name="role" defaultValue={user.role} aria-label={t("admin.users.roleOf", { name: user.displayName })} className="h-8 w-32">
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {roleLabel(r, t)}
              </option>
            ))}
          </NativeSelect>
          <Button type="submit" size="sm" variant="secondary" disabled={pending} data-testid="save-role">
            {t("admin.users.saveRole")}
          </Button>
        </form>
      </td>
      <td className="py-2 pr-3">
        <Badge variant={user.disabled ? "destructive" : "success"} data-testid="user-status">
          {user.disabled ? t("admin.users.disabled") : t("admin.users.active")}
        </Badge>
      </td>
      <td className="py-2 pr-3 text-sm text-muted-foreground">{user.lastLoginAt ? format.dateTime(user.lastLoginAt) : t("admin.neverLoggedIn")}</td>
      <td className="py-2">
        <form
          action={action}
          onSubmit={(event) => {
            const text = user.disabled ? t("admin.users.confirmUnlock", { name: user.displayName }) : t("admin.users.confirmLock", { name: user.displayName });
            if (!window.confirm(text) || !confirmOwn(user.disabled ? "" : t("admin.users.ownLockWarning"))) event.preventDefault();
          }}
        >
          <input type="hidden" name="id" value={user.id} />
          <input type="hidden" name="disabled" value={user.disabled ? "false" : "true"} />
          <Button type="submit" size="sm" variant={user.disabled ? "outline" : "destructive"} disabled={pending} data-testid="toggle-disabled">
            {user.disabled ? t("admin.users.unlock") : t("admin.users.lock")}
          </Button>
        </form>
        {local && (
          <form
            action={resetAction}
            className="mt-2"
            onSubmit={(event) => {
              if (!window.confirm(t("admin.users.confirmReset", { name: user.displayName }))) event.preventDefault();
            }}
          >
            <input type="hidden" name="id" value={user.id} />
            <input type="hidden" name="login" value={local.login ?? ""} />
            <Button type="submit" size="sm" variant="outline" disabled={resetPending} data-testid="reset-password">
              {t("admin.users.resetPassword")}
            </Button>
          </form>
        )}
        <FormFeedback state={state} />
        <FormFeedback state={resetState} />
        <OneTimePassword state={resetState} />
      </td>
    </tr>
  );
}
