import { ChatAccountRow, IssueChatCodeForm } from "@/components/chat-accounts";
import { Alert } from "@/components/ui/alert";
import { getT } from "@/i18n/server";
import { listChatAccounts } from "@/lib/api";
import { CHAT_SERVICES } from "@/lib/chat-accounts";
import { currentUser } from "@/lib/current";

export const dynamic = "force-dynamic";

/**
 * Profil → Chat-Konten (Entscheidung 0042, Baustein F): Einmalcode anfordern (nur in der Antwort der Aktion, nie in der Adresse) und die
 * gebundenen Konten ansehen und lösen. Es gibt Chat-Konten nur mit auth-Plugin.
 */
export default async function ChatAccountsPage() {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (authState === "inactive" || !me) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("chatAccounts.title")}</h1>
        <Alert data-testid="no-auth-plugin">{t("chatAccounts.noAuthPlugin")}</Alert>
      </div>
    );
  }
  const accounts = await listChatAccounts();
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">{t("chatAccounts.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("chatAccounts.intro")}</p>
      <IssueChatCodeForm services={[...CHAT_SERVICES]} />
      {accounts.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="no-chat-accounts">
          {t("chatAccounts.none")}
        </p>
      ) : (
        <table className="w-full text-left" data-testid="chat-account-table">
          <thead>
            <tr className="border-b text-sm text-muted-foreground">
              <th className="py-2 pr-3 font-medium">{t("chatAccounts.colService")}</th>
              <th className="py-2 pr-3 font-medium">{t("chatAccounts.colAccount")}</th>
              <th className="py-2 font-medium">{t("chatAccounts.colAction")}</th>
            </tr>
          </thead>
          <tbody>
            {accounts.map((account) => (
              <ChatAccountRow key={account.id} account={account} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
