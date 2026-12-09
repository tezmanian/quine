import "server-only";
import { NextResponse } from "next/server";
import { getT } from "@/i18n/server";
import { errorText } from "@/i18n/translate";
import { getMe } from "./api";
import { getAuthState } from "./auth-mode";
import { can } from "./permissions";
import { ServerError, requireSession } from "./server-client";

/**
 * Torwächter für alle Route Handler unter `/api/transfer/*` (Entscheidung 0024). Er läuft vor jedem Aufruf der Transfer-Routen
 * des Servers, denn ohne Sitzung behandelt der Server das UI-Token als Admin:
 * 1. Ursprung: nur derselbe Ursprung (Schutz gegen fremde Formular-POSTs, zusätzlich zu `SameSite=Lax`),
 * 2. Anmeldung: bei aktivem auth-Plugin ohne Cookie → 401, ohne Aufruf des Servers,
 * 3. Recht: `GET /api/me` (mit Sitzung) muss `transferData` erlauben, sonst 403.
 */
export type Guard = { ok: true } | { ok: false; response: NextResponse };

const fail = (status: number, code: string, message: string): Guard => ({ ok: false, response: NextResponse.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store" } }) });

/** Kommt die Anfrage von derselben Seite? `Sec-Fetch-Site` hat Vorrang, sonst `Origin` gegen `Host`/`X-Forwarded-Host`. */
export function isSameOrigin(request: Pick<Request, "headers">): boolean {
  const h = request.headers;
  const site = h.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  const origin = h.get("origin");
  if (origin === null) return true; // kein Browser (Browser senden bei POST immer Origin oder Sec-Fetch-Site)
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  const own = [h.get("host"), h.get("x-forwarded-host")].filter((v): v is string => v !== null && v !== "").map((v) => v.split(",")[0]?.trim().toLowerCase());
  return own.includes(host.toLowerCase());
}

export async function guardTransfer(request: Pick<Request, "headers">): Promise<Guard> {
  const { t } = await getT();
  if (!isSameOrigin(request)) return fail(403, "forbidden_origin", t("errors.forbidden_origin"));
  const authState = await getAuthState();
  if (authState === "unknown") return fail(503, "unavailable", t("errors.unavailable"));
  try {
    await requireSession(); // wirft 401 bei aktiver Anmeldung ohne Cookie, bevor der Server gefragt wird
    const me = await getMe();
    if (!can(me, "transferData")) return fail(403, "forbidden", t("transfer.error.forbidden"));
  } catch (error) {
    if (error instanceof ServerError) return fail(error.status === 0 ? 502 : error.status === 401 || error.status === 403 ? error.status : 502, error.code, errorText(error, t));
    // abgelaufene Sitzung: `serverFetch` leitet um (Next-Weiterleitung als Fehler) → hier als 401
    if (String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT")) return fail(401, "unauthenticated", t("transfer.error.sessionExpired"));
    throw error;
  }
  return { ok: true };
}
