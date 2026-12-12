import Link from "next/link";
import { getT } from "@/i18n/server";
import { LiveRefresh } from "@/components/live-refresh";
import { WorkerList } from "@/components/worker-list";
import { getSettings, getSystemPause, getWorkerMetrics, listProjects, listTasks } from "@/lib/api";
import { SystemPauseControl } from "@/components/system-pause-control";
import { workerHostInfo } from "@/lib/worker-host";
import { workerRows } from "@/lib/settings-page";
import { workerInfos } from "@/lib/worker-jobs";
import { workerProjects } from "@/lib/worker-assignment";
import { workerNetInfo } from "@/lib/worker-net";
import { workerDiskInfo } from "@/lib/worker-disk";

export const dynamic = "force-dynamic";

/**
 * Worker: woran arbeiten sie gerade? Sichtbar für jede angemeldete Rolle (wie `GET /api/settings`). Titel und Ticketnummern stammen
 * aus der Aufgabenliste, die der Benutzer ohnehin bekommt. Die Meldungen der Worker erzeugen keine Ereignisse; die Seitenleiste
 * (`SidebarRefresh`) lädt die Seite deshalb alle 60 s neu.
 */
export default async function WorkersPage() {
  const ctx = await getT();
  const { t } = ctx;
  const [view, tasks, projects, metrics, pause] = await Promise.all([getSettings(), listTasks().catch(() => []), listProjects().catch(() => []), getWorkerMetrics(), getSystemPause()]);
  return (
    <div className="space-y-6">
      <LiveRefresh />
      <h1 className="text-[26px] font-semibold leading-tight">{t("workers.title")}</h1>
      <p className="text-sm text-muted-foreground" data-testid="workers-hint">
        {t("workers.hint", { settings: "\u0000" })
          .split("\u0000")
          .flatMap((part, i) => [
            part,
            i === 0 ? (
              <Link key="s" href="/settings" className="underline">
                {t("workers.settingsLink")}
              </Link>
            ) : null,
          ])}
      </p>
      <SystemPauseControl paused={pause?.paused === true} />
      <WorkerList
        rows={workerRows(view, ctx)}
        infos={workerInfos(ctx, view.workers, tasks, projects)}
        assigned={workerProjects(view.workerAssignments, projects)}
        disks={Object.fromEntries(view.workers.map((w) => [w.workerId, workerDiskInfo(ctx, w)]))}
        hosts={Object.fromEntries(view.workers.map((w) => [w.workerId, workerHostInfo(ctx, w)]))}
        history={metrics.workers}
        now={Date.now()}
        nets={Object.fromEntries(view.workers.map((w) => [w.workerId, workerNetInfo(ctx, w.sandboxNet, projects.length > 0)]))}
      />
    </div>
  );
}
