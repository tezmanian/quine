import { getT } from "@/i18n/server";
import type { TFunction } from "@/i18n/translate";
import type { ChatOrigin } from "@/lib/types";

/** Text der Marke „aus dem Chat“ (Entscheidung 0042, Baustein F); ohne Herkunft `undefined`. */
export function chatOriginText(origin: ChatOrigin | undefined, t: TFunction): string | undefined {
  if (!origin) return undefined;
  if (origin.direct || origin.channel === undefined) return t("chatOrigin.direct", { service: origin.service });
  // Der Server liefert die Kennung roh ("-1001"); ein Präfix "<dienst>:" wird nur entfernt, wenn es da ist.
  const prefix = `${origin.service}:`;
  const channel = origin.channel.startsWith(prefix) ? origin.channel.slice(prefix.length) : origin.channel;
  return t("chatOrigin.channel", { service: origin.service, channel });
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
