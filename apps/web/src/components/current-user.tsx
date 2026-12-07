"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { UserRole } from "@quine/plugin-sdk";
import { can, type Action } from "@/lib/permissions";

/** Der angemeldete Benutzer für Client-Komponenten. Ohne auth-Plugin ist `role` nicht gesetzt: alles bleibt sichtbar. */
export interface CurrentUser {
  id?: string;
  role?: UserRole;
}

const CurrentUserContext = createContext<CurrentUser>({});

export function CurrentUserProvider({ user, children }: { user: CurrentUser; children: ReactNode }) {
  return <CurrentUserContext.Provider value={user}>{children}</CurrentUserContext.Provider>;
}

export const useCurrentUser = (): CurrentUser => useContext(CurrentUserContext);

/** Darf der angemeldete Benutzer das? Nur Komfort (Knöpfe ausblenden); der Server prüft trotzdem. */
export const useCan = (action: Action): boolean => can(useContext(CurrentUserContext).role, action);
