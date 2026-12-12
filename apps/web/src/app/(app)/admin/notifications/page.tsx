import Link from "next/link";
import { NotificationsBoard } from "@/components/notifications-board";
import { Alert } from "@/components/ui/alert";
import { getNotificationTemplates, listSecretNames } from "@/lib/api";
import { getT } from "@/i18n/server";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** Globale Vorlagen für Benachrichtigungen: nur mit der UI-Aktion `manageNotificationTemplates` (admin); der Server prüft trotzdem. */
export default async function NotificationTemplatesPage() {
  const { t } = await getT();
  const { me } = await currentUser();
  if (!me || !can(me, "manageNotificationTemplates")) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("notifications.templates.adminTitle")}</h1>
        <Alert variant="warning" data-testid="forbidden">
          {t("notifications.permissionWhat")}
        </Alert>
      </div>
    );
  }
  const view = await getNotificationTemplates().catch(() => undefined);
  if (!view) {
    return (
      <p role="alert" className="text-sm text-red-700" data-testid="notifications-error">
        {t("notifications.loadError")}
      </p>
    );
  }
  const secretNames = await listSecretNames()
    .then((r) => r.secrets.filter((s) => s.scope === "global").map((s) => s.name))
    .catch(() => []);
  return (
    <div className="space-y-6">
      <Link href="/settings" className="text-sm text-muted-foreground hover:underline">
        {t("notifications.templates.back")}
      </Link>
      <h1 className="text-2xl font-semibold">{t("notifications.templates.adminTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("notifications.templates.adminIntro")}</p>
      <NotificationsBoard targets={view.templates} secretNames={secretNames} emailConfigured={view.emailConfigured} />
    </div>
  );
}
