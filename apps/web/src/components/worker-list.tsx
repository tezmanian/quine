import Link from "next/link";
import { Fragment } from "react";
import { getT } from "@/i18n/server";
import { JobRuntime } from "@/components/job-runtime";
import { NetCheckButton } from "@/components/net-check-button";
import { WorkerConcurrencyForm } from "@/components/worker-concurrency-form";
import { isShrinking } from "@/lib/cockpit";
import type { WorkerRow } from "@/lib/settings-page";
import type { WorkerInfo } from "@/lib/worker-jobs";
import type { WorkerNetInfo } from "@/lib/worker-net";
import type { WorkerDiskInfo } from "@/lib/worker-disk";
import type { WorkerHostInfo } from "@/lib/worker-host";
import type { WorkerMetricPoint } from "@/lib/types";
import { WorkerHistory } from "@/components/worker-history";

/** Seite „Worker“: je gemeldetem Worker eine Zeile mit Status, Plätzen, wirksamen Werten mit Quelle und den laufenden Jobs. */
export async function WorkerList({ rows, infos, nets, disks = {}, hosts = {}, history = {}, now = 0, assigned = {} }: { rows: WorkerRow[]; infos: WorkerInfo[]; nets: Record<string, WorkerNetInfo>; disks?: Record<string, WorkerDiskInfo>; hosts?: Record<string, WorkerHostInfo>; history?: Record<string, WorkerMetricPoint[]>; now?: number; assigned?: Record<string, { id: string; name: string }[]> }) {
  const { t } = await getT();
  const reported = new Set(rows.map((r) => r.workerId));
  const silent = Object.keys(assigned).filter((id) => !reported.has(id) && (assigned[id]?.length ?? 0) > 0).sort();
  if (rows.length === 0 && silent.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="workers-empty">
        {t("worker.none")}
      </p>
    );
  }
  const info = new Map(infos.map((i) => [i.workerId, i]));
  return (
    <div className="space-y-4">
    {rows.length > 0 && (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm" data-testid="workers-list">
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.worker")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.status")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.slots")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.concurrency")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.values")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.jobs")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workerAssignment.worker.col")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("hostLoad.col")}</th>
            <th scope="col" className="py-2 pr-4 font-medium">{t("workers.col.disk")}</th>
            <th scope="col" className="py-2 font-medium">{t("workers.col.net")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w) => {
            const i = info.get(w.workerId);
            return (
              <Fragment key={w.workerId}>
              <tr className="align-top" data-testid={`worker-${w.workerId}`}>
                <td className="py-2 pr-4 font-mono font-medium">{i?.shortName ?? w.workerId}</td>
                <td className="py-2 pr-4">
                  <span className={w.reachable ? "" : "font-medium text-destructive"} data-testid="worker-status">
                    {t(`workers.status.${w.status}`)}
                  </span>
                  <span className="block text-xs text-muted-foreground">{w.reachable ? t("workers.lastReported", { at: w.reportedAt }) : (i?.unreachable ?? "")}</span>
                </td>
                <td className="py-2 pr-4">{i ? t(isShrinking(i.jobs.length, i.capacity) ? "workers.slotsUsedShrinking" : "workers.slotsUsed", { used: i.jobs.length, capacity: i.capacity }) : "–"}</td>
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
                <td className="py-2 pr-4">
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
                <td className="py-2 pr-4" data-testid="worker-projects">
                  <ProjectLinks projects={assigned[w.workerId]} />
                  {w.concurrency.randomId && (assigned[w.workerId]?.length ?? 0) > 0 && (
                    <p className="text-xs text-muted-foreground" data-testid="worker-random-id-hint">
                      {t("workerAssignment.worker.randomId")}
                    </p>
                  )}
                </td>
                <td className="py-2 pr-4" data-testid="worker-host">
                  <HostCell host={hosts[w.workerId]} />
                </td>
                <td className="py-2 pr-4" data-testid="worker-disk">
                  <DiskCell disk={disks[w.workerId]} host={hosts[w.workerId]} />
                </td>
                <td className="py-2" data-testid="worker-net">
                  <NetCell net={nets[w.workerId]} />
                </td>
              </tr>
              <tr className="border-b">
                <td colSpan={10} className="pb-3">
                  <WorkerHistory workerId={w.workerId} points={history[w.workerId] ?? []} now={now} labels={{ title: t("hostLoad.history.title"), empty: t("hostLoad.history.empty"), cpu: t("hostLoad.history.cpu"), ram: t("hostLoad.history.ram"), disk: t("hostLoad.history.disk"), axis: t("hostLoad.history.axis"), label: t("hostLoad.history.label", { worker: w.workerId }) }} />
                </td>
              </tr>
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
    )}
    {silent.length > 0 && (
      <div className="space-y-1" data-testid="workers-never-reported">
        <h2 className="text-sm font-semibold">{t("workerAssignment.worker.neverReported")}</h2>
        <p className="text-xs text-muted-foreground">{t("workerAssignment.worker.neverReportedHint")}</p>
        <ul className="text-sm">
          {silent.map((id) => (
            <li key={id} data-testid={`worker-silent-${id}`}>
              <span className="font-mono font-medium">{id}</span>: <ProjectLinks projects={assigned[id]} />
            </li>
          ))}
        </ul>
      </div>
    )}
    <NetCheckButton />
    </div>
  );
}

/** Projekte, die einen Worker ausdrücklich zuweisen (Links zur Projektseite); ohne: Hinweis, dass jedes Projekt ihn nutzen darf */
async function ProjectLinks({ projects }: { projects: { id: string; name: string }[] | undefined }) {
  const { t } = await getT();
  if (!projects || projects.length === 0) return <span className="text-muted-foreground">{t("workerAssignment.worker.none")}</span>;
  return (
    <ul className="space-y-1">
      {projects.map((p) => (
        <li key={p.id}>
          <Link href={`/projects/${encodeURIComponent(p.id)}`} className="underline" data-testid="worker-project-link">
            {p.name}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** Sandbox-Netz eines Workers: Warnung je nicht erreichbarem Host (nur als Text), Hinweis, Zeitpunkt der Prüfung. */
async function NetCell({ net }: { net: WorkerNetInfo | undefined }) {
  const { t } = await getT();
  if (!net || !net.known) return <span className="text-muted-foreground">{t("net.unknown")}</span>;
  return (
    <div className="space-y-1">
      {net.lines.length === 0 ? <span data-testid="worker-net-ok">{t("net.ok")}</span> : null}
      {net.lines.map((line) => (
        <p key={line} className="font-medium text-destructive" data-testid="worker-net-warning">
          {line}
        </p>
      ))}
      {net.hint && <p className="text-xs text-muted-foreground">{net.hint}</p>}
      {net.notChecked.length > 0 && <p className="text-xs text-muted-foreground">{t("net.notChecked", { hosts: net.notChecked.join(", ") })}</p>}
      {net.checkedAt && <p className="text-xs text-muted-foreground">{t("net.checkedAt", { at: net.checkedAt })}</p>}
    </div>
  );
}

/** Freier Platz eines Workers: je Ort eine Zeile, Warnung bei zu wenig Platz (der Worker holt dann keine Jobs), Zähler des Aufräumens. */
async function DiskCell({ disk, host }: { disk: WorkerDiskInfo | undefined; host?: WorkerHostInfo | undefined }) {
  const { t } = await getT();
  if (!disk || !disk.known) return <span className="text-muted-foreground">{t("disk.unknown")}</span>;
  return (
    <div className="space-y-1">
      {host?.warning && (
        <p className="font-medium text-destructive" data-testid="worker-disk-low-warning">
          {host.warning}
        </p>
      )}
      {disk.warning && (
        <p className="font-medium text-destructive" data-testid="worker-disk-warning">
          {disk.warning}
        </p>
      )}
      {disk.lines.map((line) => (
        <p key={line} className="text-xs">
          {line}
        </p>
      ))}
      {disk.cleanup && <p className="text-xs text-muted-foreground">{disk.cleanup}</p>}
    </div>
  );
}

/** CPU, RAM und Container eines Workers (ältere Worker melden sie nicht). */
async function HostCell({ host }: { host: WorkerHostInfo | undefined }) {
  const { t } = await getT();
  if (!host || !host.known) return <span className="text-muted-foreground">{t("hostLoad.unknown")}</span>;
  return (
    <div className="space-y-1">
      {host.lines.map((line) => (
        <p key={line} className="text-xs">
          {line}
        </p>
      ))}
    </div>
  );
}
