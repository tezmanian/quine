import { tOr, type TFunction } from "@/i18n/translate";
import { ticketNumber } from "./board-card";
import { statusLabel } from "./status";
import type { TaskView } from "./types";

/** Eine Abhängigkeit im Endzustand (abgebrochen, abgelehnt, fehlgeschlagen), auf die die Aufgabe wartet (Entscheidung 0028). */
export interface DependencyWarning {
  /** ID der blockierenden Aufgabe */
  id: string;
  /** Ticketnummer (`#117`), sonst die gekürzte ID */
  ref: string;
  status: string;
  /** „wartet auf #117 – abgebrochen“ */
  text: string;
  /** Darf ein Mensch sie ignorieren? */
  ignorable: boolean;
}

/** Warnungen zu den Blockern der Aufgabe, die nicht mehr `done` werden können (`blockedBy`); ignorierte und per Ticket erfüllte liefert der Server nicht mehr. */
export function dependencyWarnings(t: TFunction, task: Pick<TaskView, "blockedBy">, byId: ReadonlyMap<string, Pick<TaskView, "source">>): DependencyWarning[] {
  return (task.blockedBy ?? []).map((b) => {
    const dep = byId.get(b.id);
    const ref = (dep && ticketNumber(dep)) ?? b.id.slice(0, 8);
    const state = tOr(t, `board.deadState.${b.status}`, statusLabel(b.status, t).toLowerCase());
    return { id: b.id, ref, status: b.status, text: t("board.waitingEnded", { ref, state }), ignorable: b.ignorable === true };
  });
}
