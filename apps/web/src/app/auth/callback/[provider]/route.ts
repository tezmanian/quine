import { NextResponse, type NextRequest } from "next/server";
import { completeLogin } from "@/lib/api";
import { AUTH_COOKIE, NEXT_COOKIE, authCookieOptions, callbackUrl, isSecure, unpackNext } from "@/lib/auth";
import { ServerError, forwardedForOf } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/** Rückruf des Anbieters (Entscheidung 0017, Abschnitt 4): alle Parameter (`code`, `state` …) gehen an `complete`. */
export async function GET(request: NextRequest, context: { params: Promise<{ provider: string }> }): Promise<NextResponse> {
  const { provider } = await context.params;
  // Öffentliche Adresse: `QUINE_WEB_PUBLIC_URL` (hinter einem Reverse-Proxy ist `request.url` nicht verlässlich).
  const proto = request.headers.get("x-forwarded-proto");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const callback = callbackUrl(provider, process.env, host, proto);
  const base = callback.slice(0, callback.indexOf("/auth/callback/"));
  const secure = isSecure(proto, callback);
  const to = (path: string): NextResponse => {
    const response = NextResponse.redirect(`${base}${path}`);
    response.cookies.set(NEXT_COOKIE, "", { path: "/", maxAge: 0 });
    return response;
  };

  const input: Record<string, string> = {};
  for (const [key, value] of request.nextUrl.searchParams) input[key] = value;
  const next = unpackNext(request.cookies.get(NEXT_COOKIE)?.value, input["state"]);

  try {
    const session = await completeLogin(provider, input, callback, forwardedForOf(request.headers));
    const response = to(next);
    response.cookies.set(AUTH_COOKIE, session.sessionToken, authCookieOptions(session.expiresAt, secure));
    return response;
  } catch (error) {
    // Nur die Meldung des Servers (ohne Codes und Token); der Server schwärzt sie bereits.
    const message = error instanceof ServerError ? error.message : "Unerwarteter Fehler bei der Anmeldung";
    return to(`/login?error=${encodeURIComponent(message.slice(0, 300))}&next=${encodeURIComponent(next)}`);
  }
}
