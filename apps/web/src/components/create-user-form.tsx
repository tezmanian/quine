"use client";

import { useActionState } from "react";
import { createLocalUserAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldHelp, LabelWithHelp, helpId } from "@/components/field-help";
import { useT } from "@/i18n/provider";
import { roleLabel } from "@/lib/permissions";
import type { UserRoleName } from "@/lib/types";
import { FormFeedback } from "./form-feedback";
import { OneTimePassword } from "./one-time-password";

const ROLES: UserRoleName[] = ["viewer", "member", "maintainer", "admin"];

/** „Benutzer anlegen“ (Entscheidung 0023): Login, Anzeigename, Rolle; das Einmalpasswort erscheint einmal. */
export function CreateUserForm() {
  const t = useT();
  const [state, action, pending] = useActionState(createLocalUserAction, undefined);
  return (
    <form action={action} className="space-y-3 rounded-md border p-4" data-testid="create-user-form">
      <h2 className="text-lg font-medium">{t("admin.users.createTitle")}</h2>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <LabelWithHelp help={<FieldHelp id={helpId("new-login")}>{t("admin.users.help.login")}</FieldHelp>}>
            <Label htmlFor="new-login">{t("admin.users.login")}</Label>
          </LabelWithHelp>
          <Input id="new-login" name="login" required maxLength={64} autoComplete="off" aria-describedby={helpId("new-login")} />
        </div>
        <div className="space-y-1">
          <LabelWithHelp help={<FieldHelp id={helpId("new-displayName")}>{t("admin.users.help.displayName")}</FieldHelp>}>
            <Label htmlFor="new-displayName">{t("admin.users.displayName")}</Label>
          </LabelWithHelp>
          <Input id="new-displayName" name="displayName" maxLength={200} autoComplete="off" aria-describedby={helpId("new-displayName")} />
        </div>
        <div className="space-y-1">
          <LabelWithHelp help={<FieldHelp id={helpId("new-role")}>{t("admin.users.help.role")}</FieldHelp>}>
            <Label htmlFor="new-role">{t("admin.users.role")}</Label>
          </LabelWithHelp>
          <NativeSelect id="new-role" name="role" defaultValue="viewer" aria-describedby={helpId("new-role")}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {roleLabel(r, t)}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <Button type="submit" disabled={pending} data-testid="create-user">
        {pending ? t("admin.users.creating") : t("admin.users.create")}
      </Button>
      <FormFeedback state={state} />
      <OneTimePassword state={state} />
    </form>
  );
}
