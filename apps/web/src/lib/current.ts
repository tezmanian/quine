import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { getMe, getUserNames } from "./api";
import { AUTH_COOKIE } from "./auth";
import { getAuthState } from "./auth-mode";
import type { AuthState } from "./auth";
import type { MeView, UserName } from "./types";

export interface Current {
  authState: AuthState;
  /** Der angemeldete Benutzer; nur mit auth-Plugin und gültiger Sitzung */
  me?: MeView;
  avatarUrl?: string;
}

/** Wer ist angemeldet? Je Anfrage einmal (React `cache`). Ohne auth-Plugin oder ohne Cookie: kein Benutzer. */
export const currentUser = cache(async (): Promise<Current> => {
  const authState = await getAuthState();
  if (authState !== "active") return { authState };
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
    const names: UserName[] = await getUserNames().catch(() => []);
    const avatarUrl = names.find((n) => n.id === me.id)?.avatarUrl;
    return { authState, me, ...(avatarUrl === undefined ? {} : { avatarUrl }) };
  } catch (error) {
    // Weiterleitungen (Sitzung beendet) müssen durch; ein nicht erreichbarer Server zeigt die Seite ohne Benutzer (Hinweis kommt von der Seite selbst).
    if (String((error as { digest?: unknown }).digest ?? "").startsWith("NEXT_REDIRECT")) throw error;
    return { authState };
  }
});
