"use client";

import { useActionState } from "react";
import { deletePatchAction } from "@/app/actions";
import { useCan } from "@/components/current-user";
import { Button } from "@/components/ui/button";
import { formatBytes, patchFileName, patchInstructions } from "@/lib/patch";
import type { RunView } from "@/lib/types";
import { FormFeedback } from "./form-feedback";

/** Patch eines gescheiterten Laufs: Download, Löschen und eine kurze Anleitung (Entscheidung 0019, Baustein A). */
export function RunPatch({ taskId, run }: { taskId: string; run: Pick<RunView, "id" | "patch"> }) {
  const [state, action, pending] = useActionState(deletePatchAction, undefined);
  const mayDelete = useCan("deletePatch");
  if (!run.patch) return null;
  const fileName = patchFileName(taskId, run.id);
  const how = patchInstructions(fileName);
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm" data-testid="run-patch">
      <p>
        <a href={`/api/runs/${encodeURIComponent(run.id)}/patch`} className="font-medium underline" data-testid="patch-download" download={fileName}>
          Änderungen als Patch herunterladen
        </a>{" "}
        <span className="text-muted-foreground">
          ({formatBytes(run.patch.bytes)}, gesichert am {new Date(run.patch.createdAt).toLocaleString("de-DE")})
        </span>
      </p>
      <p className="text-muted-foreground">
        Im Klon des Projekts auf dem Stand des Standard-Branches: <code>{how.am}</code> (enthält der Patch Commits) oder <code>{how.apply}</code> (nur offene Änderungen).
      </p>
      {mayDelete && (
      <form
        action={action}
        onSubmit={(event) => {
          if (!window.confirm("Den Patch dieses Laufs unwiderruflich löschen?")) event.preventDefault();
        }}
      >
        <input type="hidden" name="taskId" value={taskId} />
        <input type="hidden" name="runId" value={run.id} />
        <Button type="submit" variant="outline" size="sm" disabled={pending} data-testid="patch-delete">
          Patch löschen
        </Button>
        <FormFeedback state={state} />
      </form>
      )}
    </div>
  );
}
