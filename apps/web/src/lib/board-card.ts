import type { BoardTask } from "./board";
import type { TFunction } from "@/i18n/translate";
import { canPauseTask, isTaskPaused } from "./pause";
import { groupSummary } from "./repos";
import { splitChipText, splitProgressText } from "./task-split";
import type { TaskView } from "./types";

/** Ticketnummer für die Karte: `#80` aus `source.externalId` (`80`, `#80`, `owner/repo#80`); bei Chat-Aufgaben nichts. */
export function ticketNumber(task: Pick<TaskView, "source">): string | undefined {
  if (task.source.kind === "chat") return undefined;
  const match = /(\d+)\s*$/.exec(task.source.externalId ?? "");
  return match ? `#${match[1]}` : undefined;
}

/** Chip „Prio 0“ bzw. „Prio 1“; ab Priorität 2 nichts. */
export function priorityChip(t: TFunction, priority: number): string | undefined {
  return priority === 0 || priority === 1 ? t("card.priority", { priority }) : undefined;
}

/** Kurzer Text im Status-Chip der Karte („Plan bereit“, „Baut“, „PR #84“, „Gemergt“, „Wartet“). */
export function statusChipText(t: TFunction, task: Pick<TaskView, "status" | "pullRequest"> & Partial<Pick<TaskView, "prGroup" | "prGroupStatus" | "split">>, blocked = false): string {
  const pr = task.pullRequest;
  // „Zerlegt“: abgeleitet aus `split`; die Aufgabe wartet nicht auf einen Bau (Status bleibt queued/approved)
  if (task.split !== undefined && (task.status === "approved" || task.status === "queued")) return t("split.statusChip");
  const group = task.prGroup !== undefined && task.prGroup.length > 1 ? task.prGroup : undefined;
  switch (task.status) {
    case "new":
      return t("card.chip.new");
    case "triage":
      return t("card.chip.triage");
    case "waiting-for-info":
      return t("card.chip.waiting");
    case "planning":
      return blocked ? t("card.chip.waiting") : t("card.chip.planning");
    case "awaiting-approval":
      return t("card.chip.planReady");
    case "approved":
    case "queued":
      return blocked ? t("card.chip.waiting") : t("card.chip.ready");
    case "running":
      return t("card.chip.building");
    case "in-review":
      if (group) return groupChip(t, group, task.prGroupStatus);
      return pr ? t("card.chipPr", { number: pr.number }) : t("card.chip.inReview");
    case "rejected":
      return t("card.chip.rejected");
    case "done":
      return pr ? t("card.chip.merged") : t("card.chip.done");
    case "failed":
      return t("card.chip.failed");
    case "cancelled":
      return t("card.chip.cancelled");
    default:
      return task.status;
  }
}

/** Chip „2/5 Teile“ am Eltern-Ticket einer Zerlegung mit Aufschlüsselung als Titel; ohne Zerlegung nichts. */
export function splitChip(t: TFunction, task: Pick<TaskView, "split">): { text: string; title: string } | undefined {
  const text = splitChipText(t, task.split);
  return text === undefined || task.split === undefined ? undefined : { text, title: t("split.chipTitle", { summary: splitProgressText(t, task.split.progress) }) };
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
export function cardNote(t: TFunction, entry: Pick<BoardTask, "task" | "blocked" | "blockerRefs" | "paused" | "taskPaused">, now: Date): string {
  const { task } = entry;
  if (entry.blockerRefs.length > 0) return t("card.on", { refs: entry.blockerRefs.join(", ") });
  if (task.status === "running" && task.runningSince) {
    const ms = now.getTime() - Date.parse(task.runningSince);
    if (Number.isFinite(ms)) return shortDuration(Math.max(0, ms));
  }
  // Pausierte Aufgabe (nicht in Endzuständen): statt der Wartezeit keine Notiz, der Chip „Pausiert“ sagt es schon.
  if (entry.taskPaused === true && task.status !== "done" && task.status !== "cancelled") return "";
  // Pausiertes Projekt: Aufgaben, die auf einen neuen Job warten, zeigen keine Wartezeit (das Board hat dafür ein Banner je Projekt).
  if (entry.paused === true && WAITS_FOR_JOB.has(task.status)) return "";
  if (task.status === "awaiting-approval") {
    const ms = now.getTime() - Date.parse(task.updatedAt);
    if (Number.isFinite(ms)) return t("card.for", { duration: shortDuration(Math.max(0, ms)) });
  }
  if (task.status === "in-review" && task.pullRequest?.ci === "running") return t("card.ciRunning");
  if (task.status === "in-review" && task.pullRequest?.ci === "failed") return t("card.ciFailed");
  return "";
}

/** Chip „Pausiert“ der Karte: nur bei pausierter Aufgabe, nicht in den Endzuständen `done` und `cancelled`. */
export function taskPausedChip(t: TFunction, entry: Pick<BoardTask, "task" | "taskPaused">): string | undefined {
  const { status } = entry.task;
  return entry.taskPaused === true && status !== "done" && status !== "cancelled" ? t("pause.chip") : undefined;
}

/**
 * Knopf in der Kopfzeile der Karte: `pause`, `resume` oder keiner. Ist das Projekt pausiert, hat der Knopf keine Wirkung
 * und entfällt; eine pausierte Aufgabe zeigt „fortsetzen“, Endzustände keinen Knopf.
 */
export function cardPauseControl(task: { status: string; paused?: unknown }, projectPaused: boolean): "pause" | "resume" | undefined {
  if (projectPaused) return undefined;
  if (isTaskPaused(task)) return "resume";
  return canPauseTask(task) ? "pause" : undefined;
}

/** Notiz einer Karte mit laufendem Job: „baut · worker-ab12 · 12 min“; ohne `now` (vor dem Mount im Browser) ohne Laufzeit. */
export function jobNote(job: { kindText: string; shortName: string; startedAt: string }, now: Date | undefined): string {
  const ms = now ? now.getTime() - Date.parse(job.startedAt) : Number.NaN;
  return [job.kindText, job.shortName, Number.isFinite(ms) ? shortDuration(Math.max(0, ms)) : undefined].filter((x) => x !== undefined).join(" · ");
}

/** Chip einer PR-Gruppe (Entscheidung 0039): „3 PRs“, mit gemeinsamem Stand („3 PRs · alle grün“), wenn er bekannt ist; unbekannt bleibt ohne Zusatz. */
export function groupChip(t: TFunction, group: NonNullable<TaskView["prGroup"]>, status?: TaskView["prGroupStatus"]): string {
  const summary = groupSummary(group, status);
  if (summary.state === "open") return t("repos.chip.group", { count: summary.count });
  return t("repos.chip.groupState", { count: summary.count, state: t(`repos.chip.state.${summary.state}`) });
}

/** Kopfzeile der Board-Karte (Ticket, Projekt, Priorität, Pause): bricht um, damit die Priorität nicht herausgedrückt wird. */
export const CARD_HEAD_CLASS = "flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground";
/** Chip-Zeile der Board-Karte: Chips brechen um, statt am Kartenrand abgeschnitten zu werden. */
export const CARD_CHIP_ROW_CLASS = "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground";
