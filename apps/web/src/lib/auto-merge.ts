import { tOr, type TFunction } from "@/i18n/translate";

/** Warum ein Pull Request in der Prüfung (noch) nicht automatisch gemergt wird (Entscheidung 0030); `code` und `text` liefert der Server. */
export interface AutoMergeBlocker {
  code: string;
  text: string;
}

/** Meldung „main ist nach Auto-Merge rot“ aus der Projektansicht (nur, solange das Projekt pausiert ist) */
export interface MainRedAlert {
  taskId: string;
  prNumber: number;
  mergeSha: string;
  at: string;
  runs: { name: string; url?: string }[];
  /** Warum der gewünschte Rerun der roten Läufe nicht ausgelöst werden konnte (Text des Servers, ohne Token) */
  rerunNote?: string;
}

/** Text des Grundes in der Sprache der Oberfläche; ein unbekannter Code zeigt den Text des Servers. */
export function blockerText(t: TFunction, blocker: AutoMergeBlocker): string {
  return tOr(t, `autoMerge.blocker.${blocker.code}`, blocker.text);
}

/** Nur `http(s)`-Verweise auf Läufe werden zu Links (der Text kommt vom Hoster). */
export function safeLink(url: string | undefined): string | undefined {
  return url !== undefined && /^https?:\/\//i.test(url) ? url : undefined;
}
