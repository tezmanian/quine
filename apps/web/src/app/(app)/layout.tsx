import type { ReactNode } from "react";
import { AppSidebar, type SidebarUser } from "@/components/app-sidebar";
import { CurrentUserProvider } from "@/components/current-user";
import { EventsProvider } from "@/components/events-provider";
import { ServerErrorBanner } from "@/components/server-error-banner";
import { getSettings, listProjects } from "@/lib/api";
import { pausedOf } from "@/lib/pause";
import { currentUser } from "@/lib/current";
import { accessMode } from "@/lib/session";
import { workerUsage } from "@/lib/worker-usage";

export const dynamic = "force-dynamic";

/**
 * Rahmen aller Seiten außer `/login` (das liegt außerhalb dieser Routengruppe und lädt keine Projekt-, Worker- oder Benutzerdaten):
 * Seitenleiste, Live-Verbindung, Hinweise des Servers. Fällt eine Abfrage aus, bleibt die Leiste benutzbar.
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  const [{ authState, me, avatarUrl }, projectList, settings] = await Promise.all([
    currentUser(),
    listProjects().catch(() => []),
    getSettings().catch(() => undefined),
  ]);
  const paused = pausedOf(settings);
  const projects = projectList.map((p) => ({ id: p.id, name: p.name, ...(paused(p.id) ? { paused: true } : {}) }));
  const workers = settings ? workerUsage(settings.workers) : undefined;
  // Das Passwort gilt nur ohne auth-Plugin; mit Plugin zeigt die Leiste den Benutzer.
  const withLogin = authState === "inactive" && accessMode(process.env).mode === "password";
  const user: SidebarUser | undefined = me ? { name: me.displayName, role: me.role, avatarUrl } : undefined;
  return (
    <CurrentUserProvider user={me ? { id: me.id, role: me.role, ...(me.actions ? { actions: me.actions } : {}), ...(me.requiredRoles ? { requiredRoles: me.requiredRoles } : {}) } : {}}>
      <EventsProvider>
        <div className="min-h-screen md:flex">
          <AppSidebar projects={projects} workers={workers} user={user} login={authState === "active" && me ? "auth" : withLogin ? "password" : "none"} />
          <main id="inhalt" tabIndex={-1} className="min-w-0 flex-1 space-y-4 px-4 py-6 md:px-8">
            <ServerErrorBanner />
            {children}
          </main>
        </div>
      </EventsProvider>
    </CurrentUserProvider>
  );
}
