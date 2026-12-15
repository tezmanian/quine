import type { EvidenceView } from "./types";

/**
 * Nachweise in Plänen (Entscheidung 0043, Baustein B): Marker `[E:<kurz-id>]` (die ersten 8 Zeichen der Nachweis-ID) in Schritten und
 * Risiken. Reine Funktionen; Texte bleiben Text (die Komponenten setzen sie nie als HTML).
 */

export type Segment = { kind: "text"; text: string } | { kind: "marker"; text: string; short: string };

const MARKER = /\[E:([0-9a-f]{8})\]/gi;

/** Zerlegt einen Text in Text und Marker (Reihenfolge bleibt; Marker mit kleingeschriebener Kurz-ID) */
export function splitMarkers(text: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of text.matchAll(MARKER)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    out.push({ kind: "marker", text: m[0], short: (m[1] ?? "").toLowerCase() });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

/** Volle ID zu einer Kurz-ID unter den zitierten IDs des Plans; `undefined` bei keinem oder mehreren Treffern */
export function resolveShort(short: string, ids: readonly string[]): string | undefined {
  const hits = ids.filter((id) => id.slice(0, 8).toLowerCase() === short.toLowerCase());
  return hits.length === 1 ? hits[0] : undefined;
}

/** Ankername des Nachweises in der Karte eines Plans (`scope` = Plan-ID, damit ältere Pläne keine doppelten IDs erzeugen) */
export const evidenceAnchor = (scope: string, id: string): string => `evidence-${scope}-${id}`;

/** Zustand eines zitierten Nachweises für die Anzeige: vorhanden, gelöscht (Löschmarker) oder unbekannt (fehlt) */
export type CitedState = "present" | "deleted" | "unknown";
export const stateOf = (view: EvidenceView | null | undefined): CitedState => (view === null || view === undefined ? "unknown" : view.deleted ? "deleted" : "present");

/** Hat der Nachweis eine herunterladbare Datei? */
export function hasFile(view: EvidenceView): boolean {
  if (view.deleted || view.ref === undefined) return false;
  if (view.kind === "screenshot") return true;
  return (view.kind === "run" || view.kind === "test") && "file" in view.ref && view.ref.file !== undefined;
}
