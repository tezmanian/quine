import type { AgentSecretView } from "./types";

/**
 * Hilfen für die Zugangsdaten der Agenten (Entscheidung 0048, Baustein C). Werte kommen hier nie vor, nur Namen, Quellen und Zeiten.
 */

/** Textschlüssel der Quelle (`agentSecrets.source.<…>`); `env` mit unbekanntem Stand der Worker-Meldung heißt „unbekannt“, nicht „nicht gesetzt“ */
export function sourceKey(secret: Pick<AgentSecretView, "source" | "env">): "project" | "global" | "env" | "none" | "unknown" {
  if (secret.source === "none" && secret.env === "unknown") return "unknown";
  return secret.source;
}

/** Namen alphabetisch, ohne die Eingabe zu verändern */
export const sortSecrets = <T extends { name: string }>(secrets: readonly T[]): T[] => [...secrets].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** `2026-12-12T10:15:00.000Z` → `2026-12-12 10:15` */
export const formatTime = (iso: string): string => iso.slice(0, 16).replace("T", " ");

/** Wer und wann zuletzt geändert hat: im Projekt die Überschreibung, sonst der globale Eintrag; ohne Eintrag `undefined` */
export function lastChange(secret: Pick<AgentSecretView, "global" | "overrides">, projectId?: string): { by: string; at: string } | undefined {
  const entry = projectId === undefined ? secret.global : secret.overrides.find((o) => o.projectId === projectId);
  return entry === undefined || entry === null ? undefined : { by: entry.updatedBy, at: formatTime(entry.updatedAt) };
}

/** Hat der Bereich (global oder Projekt) einen eigenen Wert im Tresor? Nur dann gibt es etwas zu löschen. */
export function hasOwnValue(secret: Pick<AgentSecretView, "global" | "overrides">, projectId?: string): boolean {
  return lastChange(secret, projectId) !== undefined;
}

/** Problem der Eingabe, bevor etwas zum Server geht: `value` (leer) oder `name` (fehlt). Der Wert selbst steht nie in der Meldung. */
export function formProblem(name: string, value: string): "name" | "value" | undefined {
  if (name.trim() === "") return "name";
  if (value.trim() === "") return "value";
  return undefined;
}
