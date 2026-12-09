import Link from "next/link";
import { LiveRefresh } from "@/components/live-refresh";
import { WorkerList } from "@/components/worker-list";
import { getSettings, listProjects, listTasks } from "@/lib/api";
import { workerRows } from "@/lib/settings-page";
import { workerInfos } from "@/lib/worker-jobs";

export const dynamic = "force-dynamic";

/**
 * Worker: woran arbeiten sie gerade? Sichtbar für jede angemeldete Rolle (wie `GET /api/settings`). Titel und Ticketnummern stammen
 * aus der Aufgabenliste, die der Benutzer ohnehin bekommt. Die Meldungen der Worker erzeugen keine Ereignisse; die Seitenleiste
 * (`SidebarRefresh`) lädt die Seite deshalb alle 60 s neu.
 */
export default async function WorkersPage() {
  const [view, tasks, projects] = await Promise.all([getSettings(), listTasks().catch(() => []), listProjects().catch(() => [])]);
  return (
    <div className="space-y-6">
      <LiveRefresh />
      <h1 className="text-[26px] font-semibold leading-tight">Worker</h1>
      <p className="text-sm text-muted-foreground" data-testid="workers-hint">
        Alle gemeldeten Worker mit ihren wirksamen Werten. Ein Worker, der länger als 5 Minuten nichts gemeldet hat, gilt als nicht erreichbar. Laufende Jobs
        meldet der Worker selbst (alle 60 Sekunden und vor jedem Abholen); sie sind nur so aktuell wie seine letzte Meldung. Die Werte stellen Sie in den{" "}
        <Link href="/settings" className="underline">
          Einstellungen
        </Link>{" "}
        ein.
      </p>
      <WorkerList rows={workerRows(view)} infos={workerInfos(view.workers, tasks, projects)} />
    </div>
  );
}
