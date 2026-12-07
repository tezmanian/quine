import { Alert } from "@/components/ui/alert";
import { ROLE_LABEL, requiredRole, type Action } from "@/lib/permissions";

/** Hinweis statt Formular, wenn die Rolle die Aktion nicht erlaubt (der Server würde mit 403 antworten). */
export function NoPermission({ action, what }: { action: Action; what: string }) {
  return (
    <Alert variant="warning" data-testid="no-permission">
      Für {what} ist die Rolle „{ROLE_LABEL[requiredRole(action)]}“ nötig. Bitte einen Admin um die Rolle bitten.
    </Alert>
  );
}
