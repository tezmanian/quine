import type { Logger, Project, Task } from "@quine/plugin-sdk";
import { redactTokenPatterns } from "./agents.js";
import type { TrackerRegistry } from "./intake.js";
import { marker, neutralize, withMarker } from "./ticket-comment.js";

/**
 * Prüfaufgabe ohne Änderung (Baustein zu Entscheidung 0010 Punkt 8, die unverändert bleibt): Der freigegebene Plan war ausdrücklich eine
 * Prüfung (`outcome: "check"`), der Build hat nichts geändert. Die Aufgabe endet in `done` ohne PR. Dieses Modul schreibt das Ergebnis
 * (Zusammenfassung des Laufs, fremder Text: Secrets entfernt, entschärft, gekürzt) mit Marker ins Ticket. Geschlossen wird das Ticket von der
 * Statusabgleichung der Ticket-Annahme (`setStatus("done")`); kann der Tracker das nicht, steht das im Kommentar.
 */

/** Grund am Statuswechsel nach `done` (Verlauf, Ereignis `task.status`); Benachrichtigungen erkennen daran, dass es kein Merge war */
export const CHECK_DONE_REASON = "Prüfaufgabe: keine Änderung nötig (kein Pull Request)";

/** Obergrenze des Auszugs aus der Zusammenfassung (Zeichen) */
export const CHECK_SUMMARY_MAX = 4000;

export const CHECK_TITLE = "Prüfung abgeschlossen, keine Änderung nötig";
export const CHECK_STAYS_OPEN = "Das Ticket bleibt offen, der Tracker kann es nicht schließen.";

export interface CheckOutcomeDeps {
  trackers: Pick<TrackerRegistry, "get">;
  log: Logger;
}

/** Text des Kommentars (ohne Marker): Zusammenfassung entschärft und gekürzt */
export function checkOutcomeText(summary: string | undefined, canClose: boolean): string {
  const clean = neutralize(redactTokenPatterns(summary ?? "").trim());
  const clipped = clean.length > CHECK_SUMMARY_MAX ? `${clean.slice(0, CHECK_SUMMARY_MAX).trimEnd()} …` : clean;
  const parts = [`**${CHECK_TITLE}.**`, "", clipped === "" ? "Der Lauf hat keine Zusammenfassung geliefert." : clipped];
  if (!canClose) parts.push("", CHECK_STAYS_OPEN);
  return parts.join("\n");
}

export class CheckOutcomeReports {
  private readonly done = new Set<string>();

  constructor(private readonly deps: CheckOutcomeDeps) {}

  /** Kommentar am Ticket; je Aufgabe höchstens einmal. Fehler des Trackers werden nur geloggt und ändern den Ausgang nicht. */
  async report(input: { task: Task; project: Project; summary: string | undefined }): Promise<void> {
    const { task, project } = input;
    if (this.done.has(task.id)) return;
    const externalId = task.source.kind === "tracker" ? task.source.externalId : undefined;
    const tracker = project.trackerPlugin ? this.deps.trackers.get(project.trackerPlugin) : undefined;
    if (!tracker || externalId === undefined) {
      this.done.add(task.id);
      return;
    }
    try {
      // Auch nach einem Neustart nicht doppelt, soweit der Tracker Kommentare lesen kann
      if (typeof tracker.listComments === "function") {
        const existing = await tracker.listComments(externalId).catch(() => []);
        if (existing.some((c) => c.body.includes(marker("check-outcome", task.id)))) {
          this.done.add(task.id);
          return;
        }
      }
      const canClose = typeof (tracker as { setStatus?: unknown }).setStatus === "function";
      await tracker.comment(externalId, withMarker(checkOutcomeText(input.summary, canClose), "check-outcome", task.id));
      this.done.add(task.id);
    } catch (error) {
      this.deps.log.warn("Ergebnis der Prüfaufgabe konnte nicht ins Ticket geschrieben werden", { taskId: task.id, message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
    }
  }
}
