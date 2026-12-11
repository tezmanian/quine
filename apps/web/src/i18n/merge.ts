type Area = Record<string, unknown>;

/** Oberste Schlüssel, die in mehr als einer Bereichsdatei vorkommen: `schlüssel` → Dateinamen. */
export function findDuplicateKeys(areas: Readonly<Record<string, Area>>): Record<string, string[]> {
  const owners: Record<string, string[]> = {};
  for (const [file, content] of Object.entries(areas)) for (const key of Object.keys(content)) (owners[key] ??= []).push(file);
  return Object.fromEntries(Object.entries(owners).filter(([, files]) => files.length > 1));
}

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/** Führt die Bereichsdateien einer Sprache zu einem Objekt zusammen; doppelte oberste Schlüssel sind ein Fehler. */
export function mergeAreas<T extends Record<string, Area>>(areas: T): UnionToIntersection<T[keyof T]> {
  const dups = Object.entries(findDuplicateKeys(areas));
  if (dups.length > 0) throw new Error(`Doppelte Schlüssel in Sprachdateien: ${dups.map(([k, f]) => `${k} (${f.join(", ")})`).join("; ")}`);
  return Object.assign({}, ...Object.values(areas)) as UnionToIntersection<T[keyof T]>;
}
