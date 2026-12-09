import type { ReviewFeedback } from "@quine/plugin-sdk";
import { neutralize } from "./ticket-comment.js";
import { hasQuineMarker } from "./ticket-decision.js";

/**
 * Aufträge per `/quine`-Kommentar im Pull Request (Entscheidung 0027, Baustein B): reine Funktionen für Erkennung, Aufbau des
 * gesammelten Auftragstextes und Erkennung eines Konflikt-Auftrags. Der Text stammt von Menschen mit Schreibrecht, ist aber
 * fremder Text: entschärft und begrenzt.
 */

/** Höchstlänge des Änderungswunsches bzw. des gesammelten Auftragstextes (Zeichen, inklusive Hinweis „[gekürzt]“). */
export const MAX_REVIEW_TEXT = 20_000;
export const TRUNCATED_NOTE = "[gekürzt]";
/** Höchstzahl gemerkter Aufträge je Aufgabe (ältere fallen weg) */
export const MAX_PENDING = 100;
/** Höchstzahl Verweise (Autor und Auszug) im Auftrag an den Worker */
export const MAX_REFS = 20;
export const MAX_EXCERPT = 80;

/** Kürzt auf höchstens `max` Zeichen (inklusive Hinweis), ohne ein Surrogat-Paar zu zerreißen. */
export function limitText(text: string, max: number = MAX_REVIEW_TEXT): string {
  if (text.length <= max) return text;
  const note = `\n${TRUNCATED_NOTE}`;
  let cut = text.slice(0, Math.max(0, max - note.length));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}${note}`;
}

/** Aus fremdem Text einen Namen für eine Zeile machen: keine Backticks, keine Zeilenumbrüche, entschärft. */
export const plainName = (text: string): string => neutralize(text.replace(/[`\r\n]+/g, " ").trim());

/** Ein gemerkter Auftrag: schon entschärft, `text` ohne das Präfix `/quine`. */
export interface Order {
  /** ID des Kommentars bzw. Reviews (Merker gegen Doppeltes) */
  id: string;
  author: string;
  text: string;
  /** Zeilen-Kommentare eines Reviews (`review.changes = fix`): Datei und Zeile stehen schon im Text */
  createdAt: string;
}

/**
 * Der Auftrag eines Kommentars: Text nach `/quine` am Anfang (Wortgrenze: `/quine-foo` und `/quines` zählen nicht), getrimmt.
 * `undefined`, wenn der Kommentar nicht mit `/quine` beginnt, eine Quine-Markierung trägt oder der Auftrag leer ist.
 */
export function parseQuineCommand(body: string): string | undefined {
  if (hasQuineMarker(body)) return undefined;
  const match = /^\s*\/quine(?![\p{L}\p{N}_-])(.*)$/isu.exec(body);
  if (!match) return undefined;
  const text = (match[1] ?? "").trim();
  return text === "" ? undefined : text;
}

/** Ein Auftrag aus einem Unterhaltungs-Kommentar (schon entschärft); `undefined`, wenn es keiner ist. */
export function orderFromComment(item: ReviewFeedback): Order | undefined {
  const text = parseQuineCommand(item.body);
  if (text === undefined) return undefined;
  return { id: item.id, author: item.author, text: limitText(neutralize(text)), createdAt: item.createdAt };
}

/** Auftrag zum Konflikt: Stichwort Konflikt, conflict oder merge (Wort). Fehlklassifizierung möglich, siehe inbox. */
export function isConflictOrder(order: Pick<Order, "text">): boolean {
  return /konflikt|conflict|\bmerge\b/i.test(order.text);
}

/** Gesammelter Auftragstext: je Auftrag Autor und Text, zusammen höchstens `MAX_REVIEW_TEXT` Zeichen. */
export function buildOrdersText(orders: readonly Order[]): string {
  const parts = orders.map((o, i) => `Auftrag ${i + 1} von ${plainName(o.author)}:\n${neutralize(o.text.trim())}`);
  return limitText(parts.join("\n\n"));
}

/** Verweise auf die auslösenden Kommentare: Autor und Kurzauszug (entschärft, eine Zeile), höchstens `MAX_REFS`. */
export function buildRefs(orders: readonly Order[]): { author: string; excerpt: string }[] {
  return orders.slice(0, MAX_REFS).map((o) => ({ author: plainName(o.author).slice(0, 100), excerpt: plainName(o.text.replace(/\s+/g, " ")).slice(0, MAX_EXCERPT) }));
}
