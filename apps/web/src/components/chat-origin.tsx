import { getT } from "@/i18n/server";
import type { TFunction } from "@/i18n/translate";
import type { ChatOrigin } from "@/lib/types";

/** Text der Marke „aus dem Chat“ (Entscheidung 0042, Baustein F); ohne Herkunft `undefined`. */
export function chatOriginText(origin: ChatOrigin | undefined, t: TFunction): string | undefined {
  if (!origin) return undefined;
  return origin.direct || origin.channel === undefined
    ? t("chatOrigin.direct", { service: origin.service })
    : t("chatOrigin.channel", { service: origin.service, channel: origin.channel.slice(origin.service.length + 1) });
}

/** Marke an der Aufgabe: aus welchem Chat (Dienst, Kanal) oder per Direktnachricht; nie Nutzer oder Text. */
export async function ChatOriginBadge({ origin }: { origin: ChatOrigin | undefined }) {
  const { t } = await getT();
  const text = chatOriginText(origin, t);
  if (text === undefined) return null;
  return (
    <span className="rounded-md border bg-muted px-2 py-0.5 text-xs text-foreground" data-testid="chat-origin">
      {text}
    </span>
  );
}
