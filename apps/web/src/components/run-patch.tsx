"use client";

import { useActionState } from "react";
import { deletePatchAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Button } from "@/components/ui/button";
import { useFormat, useT } from "@/i18n/provider";
import { formatBytes, patchFileName, patchInstructions } from "@/lib/patch";
import type { RunView } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

/** Patch eines gescheiterten Laufs: Download, Löschen und eine kurze Anleitung (Entscheidung 0019, Baustein A). */
export function RunPatch({ taskId, run }: { taskId: string; run: Pick<RunView, "id" | "patch"> }) {
  const t = useT();
  const format = useFormat();
  const [state, action, pending] = useActionState(deletePatchAction, undefined);
  const mayDelete = useCan("deletePatch");
  if (!run.patch) return null;
  const fileName = patchFileName(taskId, run.id);
  const how = patchInstructions(fileName);
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm" data-testid="run-patch">
      <p>
        <a href={`/api/runs/${encodeURIComponent(run.id)}/patch`} className="font-medium underline" data-testid="patch-download" download={fileName}>
          {t("ga.patch.download")}
        </a>{" "}
        <span className="text-muted-foreground">
          {t("ga.patch.saved", { size: formatBytes(run.patch.bytes, format), at: format.dateTime(run.patch.createdAt) })}
        </span>
      </p>
      <p className="text-muted-foreground">
        {t("ga.patch.howBefore")}
        <code>{how.am}</code>
        {t("ga.patch.howMiddle")}
        <code>{how.apply}</code>
        {t("ga.patch.howAfter")}
      </p>
      {mayDelete && (
      <form
        action={action}
        onSubmit={(event) => {
          if (!window.confirm(t("ga.patch.confirm"))) event.preventDefault();
        }}
      >
        <input type="hidden" name="taskId" value={taskId} />
        <input type="hidden" name="runId" value={run.id} />
        <Button type="submit" variant="outline" size="sm" disabled={pending} data-testid="patch-delete">
          {t("ga.patch.delete")}
        </Button>
        <FormFeedback state={state} />
      </form>
      )}
    </div>
  );
}
