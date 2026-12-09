import { PasswordForm } from "@/components/password-form";
import { Alert } from "@/components/ui/alert";
import { currentUser } from "@/lib/current";

export const dynamic = "force-dynamic";

/** Passwort ändern (Entscheidung 0023); auch das Ziel des Pflichtwechsels nach einem Einmalpasswort. */
export default async function PasswordPage() {
  const { authState, me } = await currentUser();
  if (authState !== "active" || !me) {
    return (
      <div className="max-w-sm space-y-4">
        <h1 className="text-2xl font-semibold">Passwort ändern</h1>
        <Alert variant="warning" data-testid="no-session">
          Das Passwort lässt sich nur mit einer Anmeldung über ein auth-Plugin ändern.
        </Alert>
      </div>
    );
  }
  return (
    <div className="max-w-sm space-y-4">
      <h1 className="text-2xl font-semibold">Passwort ändern</h1>
      {me.mustChange === true && (
        <Alert variant="warning" data-testid="must-change">
          Ihr Passwort ist ein Einmalpasswort. Bitte wählen Sie jetzt ein eigenes; bis dahin sind alle anderen Seiten gesperrt.
        </Alert>
      )}
      <PasswordForm />
    </div>
  );
}
