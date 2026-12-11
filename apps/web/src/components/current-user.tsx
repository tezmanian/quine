"use client";

import { createContext, useContext, type ReactNode } from "react";
import { can, type Action } from "@/lib/permissions";
import type { MeView, UserRoleName } from "@/lib/types";

/** Der Benutzer und seine Rechte für Client-Komponenten, aus `GET /api/me`. Ohne Antwort ist `actions` leer: nichts ist erlaubt. */
export interface CurrentUser {
  id?: string;
  role?: UserRoleName;
  actions?: MeView["actions"];
  /** Rechte je Projekt (Entscheidung 0038) */
  projects?: MeView["projects"];
  requiredRoles?: MeView["requiredRoles"];
}

const CurrentUserContext = createContext<CurrentUser>({});

export function CurrentUserProvider({ user, children }: { user: CurrentUser; children: ReactNode }) {
  return <CurrentUserContext.Provider value={user}>{children}</CurrentUserContext.Provider>;
}

export const useCurrentUser = (): CurrentUser => useContext(CurrentUserContext);

const ProjectScopeContext = createContext<string | undefined>(undefined);

/** Setzt das Projekt für alle `useCan`-Aufrufe darunter (Projekt- und Aufgabenseite), damit niemand die ID durchreichen muss. */
export function ProjectScope({ projectId, children }: { projectId: string; children: ReactNode }) {
  return <ProjectScopeContext.Provider value={projectId}>{children}</ProjectScopeContext.Provider>;
}

/**
 * Darf der angemeldete Benutzer das? Nur Komfort (Knöpfe ausblenden); der Server prüft trotzdem. Mit `projectId` (oder unter
 * `ProjectScope`) zählen die Rechte in diesem Projekt, sonst die globalen.
 */
export const useCan = (action: Action, projectId?: string): boolean => {
  const scope = useContext(ProjectScopeContext);
  return can(useContext(CurrentUserContext), action, projectId ?? scope);
};
