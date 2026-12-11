import { getT } from "@/i18n/server";
import { waitReasonText, type TitleOf } from "@/lib/wait-reason";
import type { WaitReason } from "@/lib/types";

/** Hinweis „Wartet: …“ auf der Aufgabenseite: warum die Aufgabe noch nicht startet. Ohne Grund erscheint nichts. */
export async function WaitReasonHint({ reason, titleOf }: { reason: WaitReason | undefined; titleOf?: TitleOf }) {
  if (!reason) return null;
  const ctx = await getT();
  return (
    <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status" data-testid="wait-reason-hint" data-code={reason.code}>
      <span className="font-medium">{ctx.t("queue.waitLabel")}</span> {waitReasonText(ctx, reason, titleOf)}
    </p>
  );
}
