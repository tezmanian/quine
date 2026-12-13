import { NextResponse, type NextRequest } from "next/server";
import { getT } from "@/i18n/server";
import { errorText } from "@/i18n/translate";
import { getMe } from "@/lib/api";
import { auditQuery, canViewAudit, parseAuditParams } from "@/lib/audit";
import { getAuthState } from "@/lib/auth-mode";
import { ServerError, serverFetchStream } from "@/lib/server-client";
import { isSameOrigin } from "@/lib/transfer-guard";

export const dynamic = "force-dynamic";

const fail = (status: number, code: string, message: string): NextResponse => NextResponse.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store" } });

/**
 * CSV-Export des Audit-Logs als Download (Link auf der Seite „Audit-Log“). Die Filter kommen aus der URL und werden geprüft neu
 * aufgebaut. Ohne Sitzung (bei aktivem auth-Plugin) geht kein Aufruf an den Server, denn dort gälte das UI-Token als Admin; der
 * Server prüft das Recht und filtert nach den Projekten des Benutzers. Der Download ist deshalb auch ohne Umweg über `GET /api/me` sicher.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const { t } = await getT();
  if (!isSameOrigin(request)) return fail(403, "forbidden_origin", t("errors.forbidden_origin"));
  if ((await getAuthState()) === "unknown") return fail(503, "unavailable", t("errors.unavailable"));
  const params = parseAuditParams(Object.fromEntries(request.nextUrl.searchParams.entries()));
  try {
    const me = await getMe();
    if (!canViewAudit(me)) return fail(403, "forbidden", t("audit.forbidden"));
    const query = auditQuery(params);
    const upstream = await serverFetchStream(`/api/audit/export${query === "" ? "" : `?${query}`}`, { requireSession: true });
    const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "text/csv; charset=utf-8" });
    for (const name of ["content-disposition", "x-audit-truncated"]) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    if (!headers.has("content-disposition")) headers.set("content-disposition", `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
    return new Response(upstream.body, { status: 200, headers });
  } catch (error) {
    if (error instanceof ServerError) return fail(error.status === 0 ? 502 : error.status === 401 || error.status === 403 ? error.status : 502, error.code, errorText(error, t));
    if (String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT")) return fail(401, "unauthenticated", t("audit.sessionExpired"));
    throw error;
  }
}
