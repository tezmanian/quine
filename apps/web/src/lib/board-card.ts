import type { BoardTask } from "./board";
import { PAUSED_NOTE } from "./pause";
import type { TaskView } from "./types";

/** Ticketnummer für die Karte: `#80` aus `source.externalId` (`80`, `#80`, `owner/repo#80`); bei Chat-Aufgaben nichts. */
export function ticketNumber(task: Pick<TaskView, "source">): string | undefined {
  if (task.source.kind === "chat") return undefined;
  const match = /(\d+)\s*$/.exec(task.source.externalId ?? "");
  return match ? `#${match[1]}` : undefined;
}

/** Chip „Prio 0“ bzw. „Prio 1“; ab Priorität 2 nichts. */
export function priorityChip(priority: number): string | undefined {
  return priority === 0 || priority === 1 ? `Prio ${priority}` : undefined;
}

/** Kurzer Text im Status-Chip der Karte („Plan bereit“, „Baut“, „PR #84“, „Gemergt“, „Wartet“). */
export function statusChipText(task: Pick<TaskView, "status" | "pullRequest">, blocked = false): string {
  const pr = task.pullRequest;
  switch (task.status) {
    case "new":
      return "Neu";
    case "triage":
      return "Einordnung";
    case "waiting-for-info":
      return "Wartet";
    case "planning":
      return blocked ? "Wartet" : "Plant";
    case "awaiting-approval":
      return "Plan bereit";
    case "approved":
    case "queued":
      return blocked ? "Wartet" : "Bereit";
    case "running":
      return "Baut";
    case "in-review":
      return pr ? `PR #${pr.number}` : "In Prüfung";
    case "rejected":
      return "Abgelehnt";
    case "done":
      return pr ? "Gemergt" : "Erledigt";
    case "failed":
      return "Fehlgeschlagen";
    case "cancelled":
      return "Abgebrochen";
    default:
      return task.status;
  }
}

/** Dauer kurz: „5 min“, „4 h“, „3 d“ (abgerundet; unter einer Minute „1 min“). */
export function shortDuration(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

/** Zustände, in denen die Aufgabe auf einen neuen Job wartet (Plan, Build, Review). */
const WAITS_FOR_JOB: ReadonlySet<string> = new Set(["planning", "awaiting-approval", "approved", "queued", "in-review"]);

/**
 * Kurze Notiz auf der Karte: „auf #80, #81“ bei Blockern, Laufzeit bei laufendem Lauf („23 min“), „seit 4 h“ bei
 * wartender Freigabe, „CI läuft“/„CI rot“ bei offenem PR in „In Prüfung“. Reihenfolge: Blocker, Laufzeit, Freigabe-Alter, CI.
 * Fehlt `pullRequest.ci` (der Server liefert es nicht), bleibt die Notiz leer.
 */
export function cardNote(entry: Pick<BoardTask, "task" | "blocked" | "blockerRefs" | "paused">, now: Date): string {
  const { task } = entry;
  if (entry.blockerRefs.length > 0) return `auf ${entry.blockerRefs.join(", ")}`;
  if (task.status === "running" && task.runningSince) {
    const ms = now.getTime() - Date.parse(task.runningSince);
    if (Number.isFinite(ms)) return shortDuration(Math.max(0, ms));
  }
  // Pausiertes Projekt: Aufgaben, die auf einen neuen Job warten, zeigen das statt der Wartezeit (laufende und beendete nicht).
  if (entry.paused === true && WAITS_FOR_JOB.has(task.status)) return PAUSED_NOTE;
  if (task.status === "awaiting-approval") {
    const ms = now.getTime() - Date.parse(task.updatedAt);
    if (Number.isFinite(ms)) return `seit ${shortDuration(Math.max(0, ms))}`;
  }
  if (task.status === "in-review" && task.pullRequest?.ci === "running") return "CI läuft";
  if (task.status === "in-review" && task.pullRequest?.ci === "failed") return "CI rot";
  return "";
}

/** Notiz einer Karte mit laufendem Job: „baut · worker-ab12 · 12 min“; ohne `now` (vor dem Mount im Browser) ohne Laufzeit. */
export function jobNote(job: { kindText: string; shortName: string; startedAt: string }, now: Date | undefined): string {
  const ms = now ? now.getTime() - Date.parse(job.startedAt) : Number.NaN;
  return [job.kindText, job.shortName, Number.isFinite(ms) ? shortDuration(Math.max(0, ms)) : undefined].filter((x) => x !== undefined).join(" · ");
}
