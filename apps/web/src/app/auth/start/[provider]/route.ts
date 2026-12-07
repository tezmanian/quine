import { NextResponse, type NextRequest } from "next/server";
import { startLogin } from "@/lib/api";
import { NEXT_COOKIE, callbackUrl, isSecure, nextCookieOptions, packNext, safeNext } from "@/lib/auth";
import { ServerError } from "@/lib/server-client";

export const dynamic = "force-dynamic";

/**
 * Start einer Anmeldung mit Weiterleitung (Knopf „Mit … anmelden“ auf `/login`, ein normales GET-Formular).
 *
 * Bewusst ein Route Handler statt einer Server-Aktion: Eine Server-Aktion, die per `redirect()` auf eine Adresse der eigenen
 * Seite zeigt (Test-Anbieter, später ggf. ein Anbieter auf demselben Host), navigiert im Browser nur „weich“ über den Router
 * von Next.js. Der Rückruf `/auth/callback/*` ist aber ein Route Handler, kein Seite; der Browser bliebe auf dessen Adresse
 * stehen. Ein HTTP-Redirect aus einem Route Handler ist immer eine echte Navigation.
 */
export async function GET(request: NextRequest, context: { params: Promise<{ provider: string }> }): Promise<NextResponse> {
  const { provider } = await context.params;
  const next = safeNext(request.nextUrl.searchParams.get("next") ?? undefined);
  const proto = request.headers.get("x-forwarded-proto");
  const callback = callbackUrl(provider, process.env, request.headers.get("x-forwarded-host") ?? request.headers.get("host"), proto);
  const base = callback.slice(0, callback.indexOf("/auth/callback/"));
  const loginError = (message: string): NextResponse =>
    NextResponse.redirect(`${base}/login?error=${encodeURIComponent(message.slice(0, 300))}&next=${encodeURIComponent(next)}`);
  try {
    const result = await startLogin(provider, callback);
    if (result.kind !== "redirect") return loginError("Dieser Anbieter meldet per Formular an.");
    const response = NextResponse.redirect(result.url);
    response.cookies.set(NEXT_COOKIE, packNext(result.state, next), nextCookieOptions(isSecure(proto, callback)));
    return response;
  } catch (error) {
    return loginError(error instanceof ServerError ? error.message : "Unerwarteter Fehler bei der Anmeldung");
  }
}
