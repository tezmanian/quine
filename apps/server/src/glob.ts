/**
 * Glob-Abgleich für `merge.alwaysHuman` (Entscheidung 0030). Das ist eine Sicherheitsgrenze und daher bewusst eng und streng:
 *  - `**` (als eigenes Segment) passt auf beliebig viele Ordner, auch keinen; `dir/**` passt auf alles unter `dir/`, nicht auf `dir` selbst;
 *  - `*` und `?` passen nie über ein `/` hinweg; es gibt keine Klammern, keine Negation, keine Alternativen;
 *  - Groß-/Kleinschreibung zählt nicht (auf Dateisystemen ohne Unterscheidung wäre `agents.md` dieselbe Datei);
 *  - Pfade werden vorher normalisiert (`./`, doppelte `/`, führendes `/`); ein Pfad mit `..`-Segment passt immer (im Zweifel „Mensch“).
 */

const escapeRe = (ch: string): string => ch.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/** Ein Muster pro Zeile; leere Zeilen und Zeilen mit `#` am Anfang entfallen. */
export function parseGlobs(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function segmentToRe(segment: string): string {
  let out = "";
  for (const ch of segment) out += ch === "*" ? "[^/]*" : ch === "?" ? "[^/]" : escapeRe(ch);
  return out;
}

/** Wandelt ein Muster in einen regulären Ausdruck (auf den ganzen normalisierten Pfad). */
export function globToRegExp(pattern: string): RegExp {
  const segments = normalize(pattern).split("/");
  let re = "";
  segments.forEach((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === "**") {
      // `**/` = null oder mehr Ordner; `**` am Ende = mindestens ein weiteres Segment
      re += last ? ".+" : "(?:[^/]+/)*";
    } else {
      re += segmentToRe(segment) + (last ? "" : "/");
    }
  });
  return new RegExp(`^${re}$`, "i");
}

function normalize(path: string): string {
  return path
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+/, "");
}

/** Passt ein Muster auf den Pfad (oder enthält er `..`)? */
export function matchesAny(globs: readonly RegExp[], path: string): boolean {
  const normalized = normalize(path);
  if (normalized.split("/").includes("..")) return true;
  return globs.some((re) => re.test(normalized));
}
