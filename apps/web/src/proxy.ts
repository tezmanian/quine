import { NextResponse, type NextRequest } from "next/server";
import { AUTH_COOKIE, gate } from "@/lib/auth";
import { getAuthState } from "@/lib/auth-mode";
import { SESSION_COOKIE, accessMode, verifySessionToken } from "@/lib/session";

/**
 * Zugang zur Web-UI. Gibt es auf dem Server ein auth-Plugin (Entscheidung 0017), gilt die Sitzung: Ohne Cookie geht es zur
 * Anmeldung (`/login`, `/auth/callback/*` ausgenommen), `/api/*` antwortet mit 401; die Sitzung selbst prüft der Server bei jedem
 * Aufruf. `QUINE_WEB_PASSWORD` ist dann abgeschaltet. Ohne Plugin gilt wie bisher (Entscheidung 0014, Punkt 2): mit Passwort nur
 * mit Sitzungs-Cookie, ohne Passwort offen, aber nur auf `127.0.0.1`. Weiß die UI nicht, ob ein Plugin aktiv ist (Server nicht
 * erreichbar), bleibt sie geschlossen.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const authState = await getAuthState();
  const mode = accessMode(process.env);
  const { pathname, search } = request.nextUrl;
  const decision = gate({
    pathname,
    authState,
    hasSessionCookie: (request.cookies.get(AUTH_COOKIE)?.value ?? "") !== "",
    legacy: {
      mode: mode.mode,
      ...(mode.mode === "refuse" ? { reason: mode.reason } : {}),
      passwordOk: mode.mode === "password" && verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value, process.env["QUINE_WEB_PASSWORD"] ?? ""),
    },
  });
  if (decision.kind === "refuse") return new NextResponse(decision.reason, { status: 503 });
  if (decision.kind === "pass") {
    // Der Pfad der Anfrage für Weiterleitungen aus dem Server-Code (abgelaufene Sitzung → `/login?next=…`)
    const headers = new Headers(request.headers);
    headers.set("x-quine-path", `${pathname}${search}`);
    return NextResponse.next({ request: { headers } });
  }
  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Nicht angemeldet" }, { status: 401 });
  const login = new URL("/login", request.url);
  if (pathname !== "/") login.searchParams.set("next", `${pathname}${search}`);
  return NextResponse.redirect(login);
}

// Statische Dateien von Next brauchen keine Anmeldung (sie enthalten keine Daten).
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
