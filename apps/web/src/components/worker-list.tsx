import Link from "next/link";
import type { WorkerRow } from "@/lib/settings-page";

/** Abschnitt „Worker“: je gemeldetem Worker Kennung, Status, letzte Meldung, wirksame Werte mit Quelle und laufende Jobs. */
export function WorkerList({ rows }: { rows: WorkerRow[] }) {
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="workers-empty">
        Bisher hat sich kein Worker gemeldet.
      </p>
    );
  }
  return (
    <ul className="space-y-4" data-testid="workers-list">
      {rows.map((w) => (
        <li key={w.workerId} className="space-y-1 rounded-md border p-3 text-sm" data-testid={`worker-${w.workerId}`}>
          <div className="flex flex-wrap items-baseline gap-x-3">
            <span className="font-mono font-medium">{w.workerId}</span>
            <span className={w.reachable ? "" : "font-medium text-destructive"} data-testid="worker-status">
              {w.status}
            </span>
            <span className="text-muted-foreground">zuletzt gemeldet: {w.reportedAt}</span>
          </div>
          <ul className="text-muted-foreground">
            {w.values.map((v) => (
              <li key={v.key}>
                {v.label}: {v.text}
              </li>
            ))}
          </ul>
          {w.jobs.length === 0 ? (
            <p className="text-muted-foreground">Keine laufenden Jobs.</p>
          ) : (
            <div>
              Laufende Jobs:
              <ul className="list-disc pl-5">
                {w.jobs.map((j) => (
                  <li key={j.jobId}>
                    <Link href={j.href} className="hover:underline">
                      {j.kind} · Aufgabe {j.taskId}
                    </Link>{" "}
                    <span className="text-muted-foreground">(gestartet {j.startedAt})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
