"use client";

import { useRouter } from "next/navigation";
import { useActionState } from "react";
import { resumeSystemAction } from "@/app/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import type { PauseBanner } from "@/lib/system-pause";
import { useQuineEvents } from "./events-provider";

/**
 * Banner „Pausiert von … seit …“ auf allen Seiten (Server-Komponente rechnet den Text, `layout.tsx`). Nur die Daten ändern sich
 * live: Pausiert oder setzt jemand fort, schickt der Server `system.pause` und die Seite lädt ihre Daten neu. Admins sehen „Fortsetzen“.
 * Ohne Pause (`banner` fehlt) zeigt die Komponente nichts, hört aber weiter auf das Ereignis, damit ein neues Banner sofort erscheint.
 */
export function SystemPauseBanner({ banner }: { banner: PauseBanner | undefined }) {
  const router = useRouter();
  const t = useT();
  const [, action, pending] = useActionState(resumeSystemAction, undefined);
  useQuineEvents((event) => {
    if ((event as { type: string }).type === "system.pause") router.refresh();
  });
  if (!banner) return null;
  return (
    <Alert variant="warning" className="flex flex-wrap items-center justify-between gap-3" data-testid="system-pause-banner">
      <span>
        <strong data-testid="system-pause-text">{banner.text}</strong>
        {banner.reason && <span className="ml-2" data-testid="system-pause-reason">{banner.reason}</span>}
      </span>
      {banner.canResume && (
        <form action={action}>
          <Button type="submit" variant="outline" size="sm" disabled={pending} title={t("systemPause.resumeHint")} data-testid="system-resume-button">
            {t("systemPause.resume")}
          </Button>
        </form>
      )}
    </Alert>
  );
}
