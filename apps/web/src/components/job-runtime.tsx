"use client";

import { useT } from "@/i18n/provider";
import { useNow } from "@/components/use-now";
import { jobNote } from "@/lib/board-card";
import { runtimeText } from "@/lib/worker-jobs";

/** Laufzeit „seit 12 min“; zählt im Browser weiter (alle 30 s), ohne Abfrage. Vor dem Mount leer (keine Hydration-Abweichung). */
export function JobRuntime({ startedAt }: { startedAt: string }) {
  const now = useNow();
  const t = useT();
  return <span suppressHydrationWarning>{now ? runtimeText(t, startedAt, now) : ""}</span>;
}

/** Notiz der Board-Karte: „baut · worker-ab12 · 12 min“. */
export function JobNote({ kindText, shortName, startedAt }: { kindText: string; shortName: string; startedAt: string }) {
  const now = useNow();
  return <span data-testid="task-job-note">{jobNote({ kindText, shortName, startedAt }, now)}</span>;
}
