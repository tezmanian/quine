import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, accessMode, verifySessionToken } from "@/lib/session";

/**
 * Anmeldung der Web-UI (Entscheidung 0014, Punkt 2). Mit `QUINE_WEB_PASSWORD` kommt nur durch, wer das Sitzungs-Cookie hat
 * (Seiten, Server-Aktionen und `/api/*`); ohne Passwort ist die UI offen und läuft nur lokal; außerhalb von `127.0.0.1`
 * ohne Passwort antwortet sie mit 503 (der Start selbst wird schon in `scripts/run.mjs` verweigert).
 */
export function proxy(request: NextRequest): NextResponse {
  const mode = accessMode(process.env);
  if (mode.mode === "open") return NextResponse.next();
  if (mode.mode === "refuse") return new NextResponse(mode.reason, { status: 503 });

  const { pathname, search } = request.nextUrl;
  if (pathname === "/login") return NextResponse.next();
  const password = process.env["QUINE_WEB_PASSWORD"] ?? "";
  if (verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value, password)) return NextResponse.next();
  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Nicht angemeldet" }, { status: 401 });
  const login = new URL("/login", request.url);
  if (pathname !== "/") login.searchParams.set("next", `${pathname}${search}`);
  return NextResponse.redirect(login);
}

// Statische Dateien von Next brauchen keine Anmeldung (sie enthalten keine Daten).
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
