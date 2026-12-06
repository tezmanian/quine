import { Alert } from "@/components/ui/alert";
import type { ActionState } from "@/app/actions";

/** Zeigt das Ergebnis einer Server-Aktion: Erfolg oder die Meldung des Servers im Klartext. */
export function FormFeedback({ state }: { state: ActionState | undefined }) {
  if (!state) return null;
  if (state.ok) {
    return state.message ? (
      <Alert variant="success" data-testid="form-ok">
        {state.message}
      </Alert>
    ) : null;
  }
  return (
    <Alert variant="destructive" data-testid="form-error">
      {state.error}
    </Alert>
  );
}
