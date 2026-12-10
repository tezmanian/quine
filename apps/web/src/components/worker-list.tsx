import Link from "next/link";
import { getT } from "@/i18n/server";
import { JobRuntime } from "@/components/job-runtime";
import { WorkerConcurrencyForm } from "@/components/worker-concurrency-form";
import type { WorkerRow } from "@/lib/settings-page";
import type { WorkerInfo } from "@/lib/worker-jobs";

/** Seite „Worker“: je gemeldetem Worker eine Zeile mit Status, Plätzen, wirksamen Werten mit Quelle und den laufenden Jobs. */
export async function WorkerList({ rows, infos }: { rows: WorkerRow[]; infos: WorkerInfo[] }) {
  const { t } = await getT();
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="workers-empty">
        {t("worker.none")}
      </p>
    );
  }
  const info = new Map(infos.map((i) => [i.workerId, i]));
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm" data-testid="workers-list">
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.worker")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.status")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.slots")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.concurrency")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.values")}</th>
            <th scope="col" className="py-2 font-medium">{t("workers.col.jobs")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w) => {
            const i = info.get(w.workerId);
            return (
              <tr key={w.workerId} className="border-b align-top" data-testid={`worker-${w.workerId}`}>
                <td className="py-2 pr-4 font-mono font-medium">{i?.shortName ?? w.workerId}</td>
                <td className="py-2 pr-4">
                  <span className={w.reachable ? "" : "font-medium text-destructive"} data-testid="worker-status">
                    {t(`workers.status.${w.status}`)}
                  </span>
                  <span className="block text-xs text-muted-foreground">{w.reachable ? t("workers.lastReported", { at: w.reportedAt }) : (i?.unreachable ?? "")}</span>
                </td>
                <td className="py-2 pr-4">{i ? t("workers.slotsUsed", { used: i.jobs.length, capacity: i.capacity }) : "–"}</td>
                <td className="py-2 pr-4">
                  <WorkerConcurrencyForm workerId={w.workerId} concurrency={w.concurrency} />
                </td>
                <td className="py-2 pr-4 text-muted-foreground">
                  <ul>
                    {w.values.map((v) => (
                      <li key={v.key}>
                        {v.label}: {v.text}
                      </li>
                    ))}
                  </ul>
                </td>
                <td className="py-2">
                  {!i || i.jobs.length === 0 ? (
                    <span className="text-muted-foreground">{t("workers.noJobs")}</span>
                  ) : (
                    <ul className="space-y-1">
                      {i.jobs.map((j) => (
                        <li key={j.jobId} data-testid="worker-job">
                          <span className="font-medium">{j.kindText}</span>{" "}
                          {j.href ? (
                            <Link href={j.href} className="underline">
                              {j.ticket ? `${j.ticket} ` : ""}
                              {j.title}
                            </Link>
                          ) : (
                            <span className="font-mono">{j.taskId.slice(0, 8)}</span>
                          )}
                          <span className="block text-xs text-muted-foreground">
                            {j.project ? `${j.project} · ` : ""}
                            <JobRuntime startedAt={j.startedAt} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
