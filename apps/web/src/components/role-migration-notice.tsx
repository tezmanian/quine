"use client";

import Link from "next/link";
import { useActionState } from "react";
import { ackRoleMigrationAction } from "@/app/actions";
import { FormFeedback } from "@/components/form-feedback";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";

/**
 * Hinweis für Admins nach der einmaligen Übernahme member → maintainer (Entscheidung 0038): Bisherige Mitglieder sind jetzt Maintainer.
 * Erscheint nur, wenn `GET /api/me` `roleMigrationNotice` meldet (das tut der Server nur für Admins); „Geprüft“ quittiert ihn.
 */
export function RoleMigrationNotice({ show }: { show: boolean }) {
  const t = useT();
  const [state, action, pending] = useActionState(async () => ackRoleMigrationAction(), undefined);
  if (!show) return null;
  return (
    <Alert variant="warning" data-testid="role-migration-notice">
      <p className="font-medium">{t("members.migration.title")}</p>
      <p>{t("members.migration.text")}</p>
      <form action={action} className="mt-2 flex items-center gap-3">
        <Link href="/admin/users" className="underline" data-testid="role-migration-link">
          {t("members.migration.link")}
        </Link>
        <Button type="submit" size="sm" variant="outline" disabled={pending} data-testid="role-migration-ack">
          {t("members.migration.ack")}
        </Button>
      </form>
      <FormFeedback state={state} />
    </Alert>
  );
}
