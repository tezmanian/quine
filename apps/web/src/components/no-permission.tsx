"use client";

import { Alert } from "@/components/ui/alert";
import { useCurrentUser } from "@/components/current-user";
import { useT } from "@/i18n/provider";
import { roleLabel, requiredRole, type Action } from "@/lib/permissions";

/** Hinweis statt Formular, wenn die Antwort von `/api/me` die Aktion nicht erlaubt (der Server würde mit 403 antworten). */
export function NoPermission({ action, what }: { action: Action; what: string }) {
  const user = useCurrentUser();
  const t = useT();
  return (
    <Alert variant="warning" data-testid="no-permission">
      {t("permission.needsRole", { what, role: roleLabel(requiredRole(user, action), t) })}
    </Alert>
  );
}
