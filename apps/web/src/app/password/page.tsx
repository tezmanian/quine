import { PasswordForm } from "@/components/password-form";
import { Alert } from "@/components/ui/alert";
import { LanguageSwitch } from "@/components/language-switch";
import { getT } from "@/i18n/server";
import { currentUser } from "@/lib/current";

export const dynamic = "force-dynamic";

/** Passwort ändern (Entscheidung 0023); auch das Ziel des Pflichtwechsels nach einem Einmalpasswort. */
export default async function PasswordPage() {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (authState !== "active" || !me) {
    return (
      <div className="max-w-sm space-y-4">
        <h1 className="text-2xl font-semibold">{t("password.title")}</h1>
        <Alert variant="warning" data-testid="no-session">
          {t("password.noSession")}
        </Alert>
      </div>
    );
  }
  return (
    <div className="max-w-sm space-y-4">
      <h1 className="text-2xl font-semibold">{t("password.title")}</h1>
      {me.mustChange === true && (
        <Alert variant="warning" data-testid="must-change">
          {t("password.mustChange")}
        </Alert>
      )}
      <PasswordForm />
      <LanguageSwitch />
    </div>
  );
}
