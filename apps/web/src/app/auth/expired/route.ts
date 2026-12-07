import { NextResponse, type NextRequest } from "next/server";
import { AUTH_COOKIE, safeNext } from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * Die Sitzung gilt nicht mehr (abgelaufen, beendet oder Benutzer gesperrt): Cookie löschen, dann zur Anmeldung. Ein Cookie
 * lässt sich aus einer Seite heraus nicht löschen, deshalb der Umweg über diese Route. Sie ruft den Server nicht auf.
 */
export function GET(request: NextRequest): NextResponse {
  const next = safeNext(request.nextUrl.searchParams.get("next"));
  const login = new URL("/login", request.url);
  login.searchParams.set("next", next);
  login.searchParams.set("error", "Die Sitzung ist abgelaufen oder wurde beendet. Bitte neu anmelden.");
  const response = NextResponse.redirect(login);
  response.cookies.set(AUTH_COOKIE, "", { path: "/", maxAge: 0 });
  return response;
}
