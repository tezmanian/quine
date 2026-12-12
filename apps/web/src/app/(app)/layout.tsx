import type { ReactNode } from "react";
import { AppSidebar, type SidebarUser } from "@/components/app-sidebar";
import { CommandPalette } from "@/components/command-palette";
import { ShortcutHelp } from "@/components/shortcut-help";
import { ShortcutsProvider } from "@/components/shortcuts-provider";
import { NAV_ITEMS } from "@/lib/nav";
import { slimTasks } from "@/lib/palette";
import { CurrentUserProvider } from "@/components/current-user";
import { EventsProvider } from "@/components/events-provider";
import { RoleMigrationNotice } from "@/components/role-migration-notice";
import { ServerErrorBanner } from "@/components/server-error-banner";
import { UpdateBanner } from "@/components/update-banner";
import { SystemPauseBanner } from "@/components/system-pause-banner";
import { pauseBanner } from "@/lib/system-pause";
import { getSettings, getSystemPause, getVersionInfo, listProjects, listTasks } from "@/lib/api";
import { can } from "@/lib/permissions";
import { pausedOf } from "@/lib/pause";
import { currentUser } from "@/lib/current";
import { getT } from "@/i18n/server";
import { accessMode } from "@/lib/session";
import { workerInfos } from "@/lib/worker-jobs";
import { netWarnings } from "@/lib/worker-net";
import { workerUsage } from "@/lib/worker-usage";

export const dynamic = "force-dynamic";

/**
 * Rahmen aller Seiten außer `/login` (das liegt außerhalb dieser Routengruppe und lädt keine Projekt-, Worker- oder Benutzerdaten):
 * Seitenleiste, Live-Verbindung, Hinweise des Servers. Fällt eine Abfrage aus, bleibt die Leiste benutzbar.
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  const ctx = await getT();
  const [{ authState, me, avatarUrl }, projectList, tasks, settings, systemPause] = await Promise.all([
    currentUser(),
    listProjects().catch(() => []),
    // Titel und Ticketnummern nur aus der Aufgabenliste, die der Benutzer ohnehin bekommt.
    listTasks().catch(() => []),
    getSettings().catch(() => undefined),
    // Globale Pause für das Banner: ein Lesefehler heißt kein Banner (`getSystemPause` wirft nie)
    getSystemPause(),
  ]);
  // Hinweis auf neue Version: nur für Admins (UI-Aktion viewSystem); ein Lesefehler zeigt kein Banner. Für andere Rollen gar kein Aufruf.
  const version = can(me, "viewSystem") ? await getVersionInfo() : undefined;
  const paused = pausedOf(settings);
  const projects = projectList.map((p) => ({ id: p.id, name: p.name, ...(paused(p.id) ? { paused: true } : {}) }));
  // Für die Palette nur schlanke Felder der ohnehin geladenen Aufgaben (die zuletzt aktualisierten, begrenzt).
  const paletteTasks = slimTasks(tasks, projects);
  const workers = settings ? { usage: workerUsage(settings.workers), workers: workerInfos(ctx, settings.workers, tasks, projects), net: netWarnings(ctx.t, settings.workers, projects.length > 0) } : undefined;
  // Das Passwort gilt nur ohne auth-Plugin; mit Plugin zeigt die Leiste den Benutzer.
  const withLogin = authState === "inactive" && accessMode(process.env).mode === "password";
  const user: SidebarUser | undefined = me ? { name: me.displayName, role: me.role, avatarUrl } : undefined;
  return (
    <CurrentUserProvider user={me ? { id: me.id, role: me.role, ...(me.actions ? { actions: me.actions } : {}), ...(me.projects ? { projects: me.projects } : {}), ...(me.requiredRoles ? { requiredRoles: me.requiredRoles } : {}) } : {}}>
      <EventsProvider>
        <ShortcutsProvider>
        <div className="min-h-screen md:flex">
          <AppSidebar projects={projects} workers={workers} user={user} login={authState === "active" && me ? "auth" : withLogin ? "password" : "none"} />
          <main id="inhalt" tabIndex={-1} className="min-w-0 flex-1 space-y-4 px-4 py-6 md:px-8">
            <ServerErrorBanner />
            <SystemPauseBanner banner={pauseBanner(ctx, systemPause, can(me, "pauseSystem"))} />
            <RoleMigrationNotice show={me?.role === "admin" && me.roleMigrationNotice === true} />
            <UpdateBanner info={version} t={ctx.t} format={ctx.format} />
            {children}
          </main>
        </div>
        <CommandPalette pages={NAV_ITEMS} projects={projects.map((p) => ({ id: p.id, name: p.name }))} tasks={paletteTasks} />
        <ShortcutHelp />
        </ShortcutsProvider>
      </EventsProvider>
    </CurrentUserProvider>
  );
}
