import { ApiTokenRow, CreateApiTokenForm } from "@/components/api-tokens";
import { Alert } from "@/components/ui/alert";
import { getT } from "@/i18n/server";
import { listApiTokens } from "@/lib/api";
import { currentUser } from "@/lib/current";

export const dynamic = "force-dynamic";

/**
 * Profil → API-Tokens (Entscheidung 0032): persönliche Tokens für MCP-Clients anlegen, ansehen und widerrufen. Das Klartext-Token
 * erscheint nur einmal nach dem Anlegen. Es gibt Tokens nur mit auth-Plugin; `admin` sieht alle Tokens mit Besitzer.
 */
export default async function ApiTokensPage() {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (authState === "inactive" || !me) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("apiTokens.title")}</h1>
        <Alert data-testid="no-auth-plugin">{t("apiTokens.noAuthPlugin")}</Alert>
      </div>
    );
  }
  const tokens = await listApiTokens();
  const isAdmin = me.role === "admin";
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">{t("apiTokens.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("apiTokens.intro")}</p>
      <CreateApiTokenForm ownRole={me.role} />
      {tokens.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="no-api-tokens">
          {t("apiTokens.none")}
        </p>
      ) : (
        <table className="w-full text-left" data-testid="api-token-table">
          <thead>
            <tr className="border-b text-sm text-muted-foreground">
              <th className="py-2 pr-3 font-medium">{t("apiTokens.colName")}</th>
              {isAdmin && <th className="py-2 pr-3 font-medium">{t("apiTokens.colOwner")}</th>}
              <th className="py-2 pr-3 font-medium">{t("apiTokens.colRole")}</th>
              <th className="py-2 pr-3 font-medium">{t("apiTokens.colExpires")}</th>
              <th className="py-2 pr-3 font-medium">{t("apiTokens.colLastUsed")}</th>
              <th className="py-2 font-medium">{t("apiTokens.colAction")}</th>
            </tr>
          </thead>
          <tbody>
            {tokens.map((token) => (
              <ApiTokenRow key={token.id} token={token} showOwner={isAdmin} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
