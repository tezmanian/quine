import { getT } from "@/i18n/server";
import { assignmentHint } from "@/lib/worker-assignment";
import type { WorkerAssignment } from "@/lib/types";

/**
 * Hinweis „Kein zugewiesener Worker erreichbar: …“ auf der Projekt- und der Aufgabenseite. Nur sichtbar, wenn das Projekt Worker
 * zuweist und keiner davon innerhalb von 10 Minuten gemeldet hat; die Jobs bleiben in der Warteschlange (kein Fehlschlag).
 */
export async function WorkerAssignmentHint({ assignment, scope }: { assignment: WorkerAssignment | undefined; scope: "project" | "task" }) {
  const { t } = await getT();
  const text = assignmentHint(assignment, t);
  if (!text) return null;
  return (
    <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status" data-testid={`${scope}-worker-assignment-hint`}>
      {text}
    </p>
  );
}
