"use client";

import { useActionState } from "react";
import { changePasswordAction } from "@/app/actions";
import { useT } from "@/i18n/provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FormFeedback } from "./form-feedback";

/** Passwort ändern (auch Ziel des Pflichtwechsels). Passwortfelder sind unkontrolliert und werden nirgends gemerkt. */
export function PasswordForm() {
  const t = useT();
  const [state, action, pending] = useActionState(changePasswordAction, undefined);
  return (
    <form action={action} className="space-y-3" data-testid="password-form">
      <div className="space-y-1">
        <Label htmlFor="oldPassword">{t("password.old")}</Label>
        <Input id="oldPassword" name="oldPassword" type="password" required autoComplete="current-password" autoFocus />
      </div>
      <div className="space-y-1">
        <Label htmlFor="newPassword">{t("password.new")}</Label>
        <Input id="newPassword" name="newPassword" type="password" required minLength={12} maxLength={256} autoComplete="new-password" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="confirmPassword">{t("password.confirm")}</Label>
        <Input id="confirmPassword" name="confirmPassword" type="password" required minLength={12} maxLength={256} autoComplete="new-password" />
      </div>
      <FormFeedback state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? t("password.changing") : t("password.title")}
      </Button>
    </form>
  );
}
