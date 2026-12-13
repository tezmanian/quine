import Link from "next/link";
import { getT } from "@/i18n/server";
import { LiveRefresh } from "@/components/live-refresh";
import { getQueue, listTasks } from "@/lib/api";
import { tOr } from "@/i18n/translate";
import { isShrinking } from "@/lib/cockpit";
import { workerShortName } from "@/lib/worker-jobs";
import { waitReasonText } from "@/lib/wait-reason";
import type { QueueEntry } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * Warteschlange (Vorbild: Dagu): Worker mit Plätzen und Belegung, laufende und wartende Aufgaben in der Reihenfolge der Vergabe
 * (Priorität, dann Alter), je wartender Aufgabe der Grund, warum sie noch nicht startet. Sichtbar für jede angemeldete Rolle.
 */
export default async function QueuePage() {
  const ctx = await getT();
  const { t } = ctx;
  const [queue, tasks] = await Promise.all([getQueue(), listTasks().catch(() => [])]);
  const titles = new Map<string, string>([...tasks.map((x) => [x.id, x.title] as const), ...[...queue.running, ...queue.waiting].map((x) => [x.taskId, x.title] as const)]);
  const titleOf = (id: string): string | undefined => titles.get(id);
  const row = (entry: QueueEntry, index: number) => (
    <tr key={entry.taskId} className="border-b align-top" data-testid="queue-row" data-task={entry.taskId}>
      <td className="py-2 pr-4 text-muted-foreground">{index + 1}</td>
      <td className="py-2 pr-4">
        <Link href={`/tasks/${entry.taskId}`} className="font-medium underline-offset-2 hover:underline">
          {entry.title}
        </Link>
      </td>
      <td className="py-2 pr-4 text-muted-foreground">{t("queue.priority", { priority: entry.priority })}{entry.prWork ? ` · ${t("queue.prWork")}` : ""}</td>
      <td className="py-2 text-sm" data-testid="queue-reason" data-code={entry.waitReason?.code}>
        {entry.status === "running" ? null : entry.waitReason ? <span className="text-amber-800">{waitReasonText(ctx, entry.waitReason, titleOf)}</span> : <span className="text-muted-foreground">{t("queue.startable")}</span>}
      </td>
    </tr>
  );
  const taskTable = (entries: QueueEntry[], empty: string, testId: string) =>
    entries.length === 0 ? (
      <p className="text-sm text-muted-foreground" data-testid={`${testId}-empty`}>
        {empty}
      </p>
    ) : (
      <table className="w-full text-left text-sm" data-testid={testId}>
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            <th scope="col" className="py-2 pr-4 font-medium">{t("queue.position")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("queue.colTask")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("queue.colPriority")}</th>
            <th scope="col" className="py-2 font-medium">{t("queue.colReason")}</th>
          </tr>
        </thead>
        <tbody>{entries.map(row)}</tbody>
      </table>
    );
  return (
    <div className="space-y-6">
      <LiveRefresh />
      <h1 className="text-[26px] font-semibold leading-tight">{t("queue.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("queue.hint")}</p>

      <section className="space-y-2" aria-labelledby="queue-workers">
        <h2 id="queue-workers" className="text-lg font-semibold">{t("queue.workers")}</h2>
        {queue.workers.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="queue-workers-empty">{t("queue.workersNone")}</p>
        ) : (
          <table className="w-full text-left text-sm" data-testid="queue-workers">
            <thead>
              <tr className="border-b text-xs text-muted-foreground">
                <th scope="col" className="py-2 pr-4 font-medium">{t("queue.colWorker")}</th>
                <th scope="col" className="py-2 pr-4 font-medium">{t("queue.colSlots")}</th>
                <th scope="col" className="py-2 font-medium">{t("queue.colBusy")}</th>
              </tr>
            </thead>
            <tbody>
              {queue.workers.map((w) => (
                <tr key={w.workerId} className="border-b align-top" data-testid="queue-worker" data-worker={w.workerId}>
                  <td className="py-2 pr-4 font-medium">
                    {workerShortName(w.workerId)}
                    {!w.reachable && <span className="ml-2 text-xs font-normal text-red-700">{t("queue.unreachable")}</span>}
                  </td>
                  <td className="py-2 pr-4">{w.busy === 0 ? `${t("queue.idle")} (${w.capacity})` : t(isShrinking(w.busy, w.capacity) ? "queue.slotsShrinking" : "queue.slots", { busy: w.busy, capacity: w.capacity })}</td>
                  <td className="py-2">
                    {w.jobs.map((j) => (
                      <div key={j.runId}>
                        {tOr(t, `queue.kind.${j.kind}`, j.kind)}{" "}
                        <Link href={`/tasks/${j.taskId}`} className="underline-offset-2 hover:underline">
                          {titleOf(j.taskId) ?? j.taskId}
                        </Link>
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="space-y-2" aria-labelledby="queue-running">
        <h2 id="queue-running" className="text-lg font-semibold">{t("queue.running")}</h2>
        {taskTable(queue.running, t("queue.runningNone"), "queue-running")}
      </section>

      <section className="space-y-2" aria-labelledby="queue-waiting">
        <h2 id="queue-waiting" className="text-lg font-semibold">{t("queue.waiting")}</h2>
        {taskTable(queue.waiting, t("queue.waitingNone"), "queue-waiting")}
      </section>
    </div>
  );
}
