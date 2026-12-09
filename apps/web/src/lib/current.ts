import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getMe, getUserNames } from "./api";
import { AUTH_COOKIE } from "./auth";
import { getAuthState } from "./auth-mode";
import type { AuthState } from "./auth";
import type { MeView, UserName } from "./types";

export interface Current {
  authState: AuthState;
  /** Der angemeldete Benutzer (mit auth-Plugin nur bei gültiger Sitzung) samt `actions`; ohne Antwort des Servers fehlt er */
  me?: MeView;
  avatarUrl?: string;
}

/** Wer ist angemeldet? Je Anfrage einmal (React `cache`). Mit auth-Plugin ohne Cookie: kein Benutzer. */
export const currentUser = cache(async (): Promise<Current> => {
  const authState = await getAuthState();
  if (authState === "unknown") return { authState };
  if (authState === "inactive") {
    // Ohne auth-Plugin kommen die Rechte trotzdem vom Server (`actions`: alles erlaubt); schlägt der Abruf fehl, bleibt alles gesperrt.
    try {
      return { authState, me: await getMe() };
    } catch (error) {
      if (String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT")) throw error;
      return { authState };
    }
  }
  let hasCookie = false;
  try {
    hasCookie = ((await cookies()).get(AUTH_COOKIE)?.value ?? "") !== "";
  } catch {
    // außerhalb einer Anfrage
  }
  if (!hasCookie) return { authState };
  // Ein 401 (Sitzung beendet) leitet `serverFetch` über `/auth/expired` zur Anmeldung um.
  try {
    const me = await getMe();
    if (me.mustChange === true) {
      // Pflichtwechsel (Entscheidung 0023): alles andere ist gesperrt, auch die Namensliste.
      const path = (await headers()).get("x-quine-path") ?? "/";
      if (path !== "/password" && !path.startsWith("/password?")) redirect("/password");
      return { authState, me };
    }
    const names: UserName[] = await getUserNames().catch(() => []);
    const avatarUrl = names.find((n) => n.id === me.id)?.avatarUrl;
    return { authState, me, ...(avatarUrl === undefined ? {} : { avatarUrl }) };
  } catch (error) {
    // Weiterleitungen (Sitzung beendet) müssen durch; ein nicht erreichbarer Server zeigt die Seite ohne Benutzer (Hinweis kommt von der Seite selbst).
    if (String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT")) throw error;
    return { authState };
  }
});
