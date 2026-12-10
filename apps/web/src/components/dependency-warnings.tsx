"use client";

import { useActionState } from "react";
import { taskControlAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import type { DependencyWarning } from "@/lib/dependency-warning";
import { FormFeedback } from "./form-feedback";

/**
 * Warnung „wartet auf #117 – abgebrochen“ je Abhängigkeit im Endzustand, mit dem Knopf „Abhängigkeit ignorieren“ (Entscheidung 0028).
 * Der Knopf erscheint nur mit dem Recht wie beim Freigeben (Komfort; der Server prüft selbst) und nur für Blocker, die man ignorieren darf.
 */
export function DependencyWarnings({ taskId, warnings }: { taskId: string; warnings: readonly DependencyWarning[] }) {
  const t = useT();
  const [state, action, pending] = useActionState(taskControlAction, undefined);
  const may = useCan("ignoreDependency");
  if (warnings.length === 0) return null;
  return (
    <form action={action} className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" data-testid="dependency-warnings">
      <input type="hidden" name="taskId" value={taskId} />
      <input type="hidden" name="action" value="ignore-dependency" />
      <ul className="space-y-2">
        {warnings.map((w) => (
          <li key={w.id} className="flex flex-wrap items-center gap-2" data-testid="dependency-warning">
            <span>{w.text}</span>
            {may && w.ignorable && (
              <Button type="submit" name="dependencyId" value={w.id} variant="outline" size="sm" disabled={pending} data-testid="ignore-dependency" title={t("ga.controls.ignoreHint")}>
                {t("ga.controls.ignoreDependency")}
              </Button>
            )}
          </li>
        ))}
      </ul>
      <FormFeedback state={state} />
    </form>
  );
}
