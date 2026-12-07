import type { UserName } from "./types";

/** Anzeigename einer Benutzer-ID (`createdBy`, `approval.by`): `system` und `github:<login>` bleiben, wie sie sind. */
export function displayUser(id: string | undefined, names: readonly UserName[]): string {
  if (id === undefined || id === "") return "";
  if (id === "system" || id.startsWith("github:")) return id;
  const found = names.find((n) => n.id === id);
  if (found) return found.displayName;
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}
