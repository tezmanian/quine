"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { UserRole } from "@quine/plugin-sdk";
import { can, type Action } from "@/lib/permissions";
import type { MeView } from "@/lib/types";

/** Der Benutzer und seine Rechte für Client-Komponenten, aus `GET /api/me`. Ohne Antwort ist `actions` leer: nichts ist erlaubt. */
export interface CurrentUser {
  id?: string;
  role?: UserRole;
  actions?: MeView["actions"];
  requiredRoles?: MeView["requiredRoles"];
}

const CurrentUserContext = createContext<CurrentUser>({});

export function CurrentUserProvider({ user, children }: { user: CurrentUser; children: ReactNode }) {
  return <CurrentUserContext.Provider value={user}>{children}</CurrentUserContext.Provider>;
}

export const useCurrentUser = (): CurrentUser => useContext(CurrentUserContext);

/** Darf der angemeldete Benutzer das? Nur Komfort (Knöpfe ausblenden); der Server prüft trotzdem. */
export const useCan = (action: Action): boolean => can(useContext(CurrentUserContext), action);
