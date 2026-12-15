import type { Id } from "@quine/plugin-sdk";

/**
 * Nachweise in Plänen zitieren (Entscheidung 0043, Baustein B). Reine Funktionen: Marker `[E:<kurz-id>]` (die ersten 8 Zeichen der
 * Nachweis-ID) in Schritten und Risiken sowie `evidenceIds` müssen auf vorhandene Nachweise desselben Projekts zeigen. Kurz-IDs
 * werden eindeutig aufgelöst, sonst abgelehnt (nicht geraten). Gespeichert werden volle IDs.
 */

/** Länge der Kurz-ID (Zeichen) */
export const SHORT_ID_LENGTH = 8;
const MARKER = /\[E:([0-9a-f]{8})\]/gi;
const SHORT = /^[0-9a-f]{8}$/i;
const FULL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Höchstzahl der Einzelbefunde in der Fehlermeldung */
const MAX_ISSUES = 20;

export const shortIdOf = (id: Id): string => id.slice(0, SHORT_ID_LENGTH).toLowerCase();

/** Marker (Kleinbuchstaben, ohne Doppelte, in Reihenfolge des Auftretens) aus den Texten */
export function extractMarkers(texts: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(MARKER)) seen.add((m[1] ?? "").toLowerCase());
  return [...seen];
}

/** Nachweis, soweit die Prüfung ihn braucht */
export interface CitableEvidence {
  id: Id;
  projectId: Id;
  deleted: boolean;
}

export type CitationResult = { ok: true; evidenceIds: string[] } | { ok: false; issues: string[] };

/**
 * Prüft die Zitate eines Plans. `known` sind die Nachweise des Projekts; Nachweise anderer Projekte zählen als unbekannt.
 * `alreadyCited` sind IDs, die schon in früheren Plänen der Aufgabe standen: nur diese dürfen auf einen gelöschten Nachweis zeigen.
 * Ergebnis: volle IDs (aus `evidenceIds` und Markern, ohne Doppelte, in Reihenfolge).
 */
export function checkCitations(
  plan: { steps: readonly string[]; risks: readonly string[]; evidenceIds: readonly string[] },
  projectId: Id,
  known: readonly CitableEvidence[],
  alreadyCited: ReadonlySet<Id> = new Set(),
): CitationResult {
  const own = known.filter((e) => e.projectId === projectId);
  const byFull = new Map(own.map((e) => [e.id.toLowerCase(), e]));
  const byShort = new Map<string, CitableEvidence[]>();
  for (const e of own) byShort.set(shortIdOf(e.id), [...(byShort.get(shortIdOf(e.id)) ?? []), e]);
  const issues: string[] = [];
  const out: string[] = [];
  const add = (found: CitableEvidence, label: string): void => {
    if (found.deleted && !alreadyCited.has(found.id)) {
      issues.push(`${label}: Der Nachweis ist gelöscht und darf nicht neu zitiert werden`);
      return;
    }
    if (!out.includes(found.id)) out.push(found.id);
  };
  const resolveShort = (short: string, label: string): void => {
    const hits = byShort.get(short.toLowerCase()) ?? [];
    if (hits.length === 0) issues.push(`${label}: Unbekannter Nachweis ${short} (kein Nachweis dieses Projekts)`);
    else if (hits.length > 1) issues.push(`${label}: Die Kurz-ID ${short} ist mehrdeutig; bitte die volle ID in evidenceIds nennen und den Marker entfernen`);
    else add(hits[0] as CitableEvidence, label);
  };
  for (const raw of plan.evidenceIds) {
    const label = `evidenceIds[${JSON.stringify(raw.slice(0, 60))}]`;
    if (FULL.test(raw)) {
      const found = byFull.get(raw.toLowerCase());
      if (found) add(found, label);
      else issues.push(`${label}: Unbekannter Nachweis (kein Nachweis dieses Projekts)`);
    } else if (SHORT.test(raw)) resolveShort(raw, label);
    else issues.push(`${label}: Erwartet wird eine Nachweis-ID (voll oder die ersten ${SHORT_ID_LENGTH} Zeichen)`);
  }
  for (const marker of extractMarkers([...plan.steps, ...plan.risks])) resolveShort(marker, `Marker [E:${marker}]`);
  if (issues.length > 0) return { ok: false, issues: issues.slice(0, MAX_ISSUES) };
  return { ok: true, evidenceIds: out };
}

/** Alle IDs, die frühere Pläne zitieren (volle IDs aus `evidenceIds`, Marker über `known`), für die Regel zu gelöschten Nachweisen */
export function citedBefore(plans: readonly { steps: readonly string[]; risks: readonly string[]; evidenceIds: readonly string[] }[], known: readonly CitableEvidence[]): Set<Id> {
  const cited = new Set<Id>();
  for (const plan of plans) {
    for (const id of plan.evidenceIds) {
      const hit = known.find((e) => e.id.toLowerCase() === id.toLowerCase() || (SHORT.test(id) && shortIdOf(e.id) === id.toLowerCase()));
      if (hit) cited.add(hit.id);
    }
    for (const marker of extractMarkers([...plan.steps, ...plan.risks])) for (const e of known) if (shortIdOf(e.id) === marker) cited.add(e.id);
  }
  return cited;
}
