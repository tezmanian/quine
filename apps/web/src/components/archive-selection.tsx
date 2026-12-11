"use client";

import { useActionState, useState, type ChangeEvent, type ReactNode } from "react";
import { bulkArchiveAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { FormFeedback } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";

const boxes = (formId: string): HTMLInputElement[] => [...document.querySelectorAll<HTMLInputElement>(`input[name="ids"][form="${formId}"]`)];

/** Checkbox einer Zeile; gehört per `form`-Attribut zur Leiste (`ArchiveSelection`). Ohne Recht `archiveTask` gibt es keine Auswahl. */
export function RowCheck({ formId, taskId }: { formId: string; taskId: string }) {
  const allowed = useCan("archiveTask");
  const t = useT();
  if (!allowed) return null;
  return <input type="checkbox" name="ids" value={taskId} form={formId} aria-label={t("taskArchive.selectRow")} data-testid="row-select" />;
}

/**
 * Aktionsleiste über einer Tabelle: „Alle auswählen“, Zähler und die Sammelaktionen (`modes`). Die Zeilen-Checkboxen
 * (`RowCheck`) hängen per `form`-Attribut an dieser Leiste; die Tabelle bleibt eine Server-Komponente.
 * Teilerfolg meldet die Leiste mit den Gründen des Servers.
 */
export function ArchiveSelection({ formId, modes, children }: { formId: string; modes: ("archive" | "unarchive")[]; children: ReactNode }) {
  const [state, action, pending] = useActionState(bulkArchiveAction, undefined);
  const [count, setCount] = useState(0);
  const allowed = useCan("archiveTask");
  const t = useT();
  const refresh = (): void => setCount(boxes(formId).filter((b) => b.checked).length);
  const toggleAll = (e: ChangeEvent<HTMLInputElement>): void => {
    for (const b of boxes(formId)) b.checked = e.target.checked;
    refresh();
  };
  return (
    <div className="space-y-2" onChange={(e) => (e.target as HTMLInputElement).name === "ids" && refresh()}>
      {allowed && (
        <form id={formId} action={action} role="group" aria-label={t("taskArchive.bulkAria")} className="flex flex-wrap items-center gap-3" data-testid="archive-bulk">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" onChange={toggleAll} data-testid="select-all" />
            {t("taskArchive.selectAll")}
          </label>
          <span className="text-sm text-muted-foreground" aria-live="polite" data-testid="selected-count">
            {t("taskArchive.selected", { count })}
          </span>
          {modes.includes("unarchive") && (
            <Button type="submit" name="mode" value="unarchive" variant="outline" size="sm" disabled={pending || count === 0} data-testid="bulk-unarchive">
              {t("taskArchive.bulkRestore")}
            </Button>
          )}
          {modes.includes("archive") && (
            <Button type="submit" name="mode" value="archive" variant="outline" size="sm" disabled={pending || count === 0} data-testid="bulk-archive">
              {t("taskArchive.bulkArchive")}
            </Button>
          )}
          <FormFeedback state={state} />
        </form>
      )}
      {children}
    </div>
  );
}
