import { renderTemplate, slugify } from "./template.js";

/** Festes Präfix: Quine erkennt seine Branches daran */
export const BRANCH_PREFIX = "quine/";
export const MAX_BRANCH_LENGTH = 60;
/** Standard-Vorlage: ergibt genau `quine/<task-id>` */
export const DEFAULT_BRANCH_TEMPLATE = "{{ task.id }}";

export interface BranchVars {
  ticket: { id: string; key: string };
  task: { id: string };
  title: string;
  project: { slug: string };
  kind: string;
}

/** Beispiel-Ticket für Prüfung und Vorschau. `ticket.key` und `kind` sind immer gesetzt (ggf. leer). */
export const SAMPLE_BRANCH_VARS: BranchVars = {
  ticket: { id: "248", key: "QUI-248" },
  task: { id: "01a26649" },
  title: "Branch-Namen per Template einstellbar (Größe & Ärger)",
  project: { slug: "quine" },
  kind: "feature",
};

export interface BranchNameInput {
  template: string;
  vars: BranchVars;
  taskId: string;
  /** Bereits vergebene Branch-Namen anderer Tasks */
  taken?: Iterable<string>;
}

export interface BranchNameResult {
  name: string;
  /** Gesetzt, wenn auf den Standard zurückgefallen wurde (für den Log-Hinweis) */
  fallbackReason?: string;
}

/** Gründe, warum ein Name nach `git check-ref-format` ungültig ist; `null` = gültig. */
export function checkRefFormat(name: string): string | null {
  if (name.length === 0) return "leer";
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f]/.test(name)) return "enthält Steuerzeichen oder Leerzeichen";
  if (/[~^:?*[\\]/.test(name)) return "enthält ein unzulässiges Zeichen (~ ^ : ? * [ \\)";
  if (name.includes("..")) return "enthält ..";
  if (name.includes("@{")) return "enthält @{";
  if (name === "@") return "ist @";
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) return "hat ein leeres Segment";
  if (name.endsWith(".")) return "endet auf .";
  if (name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) return "ein Segment beginnt mit . oder endet auf .lock";
  return null;
}

/** Eindeutiger Teil der Task-ID: Slug ohne `-`; bei UUIDv7 stehen vorn die Zeitstempel-Bits, deshalb nimmt der Aufrufer die letzten Zeichen. */
function idTail(taskId: string): string {
  return slugify(taskId).replace(/-/g, "") || "task";
}

/**
 * Branch-Namen bilden: `quine/` + Slug der gerenderten Vorlage, höchstens 60 Zeichen, gültig nach `git check-ref-format`.
 * Leer, ungültig oder Fehler ⇒ Rückfall auf `quine/<task-id>` (mit `fallbackReason`). Die Standard-Vorlage nimmt die Task-ID unverändert
 * (kein Slug), damit das bisherige Schema erhalten bleibt. Kollision mit `taken` ⇒ die letzten 8 Zeichen der Task-ID anhängen,
 * erneut prüfen, dann 12 Zeichen, dann die ganze ID; ist auch das belegt ⇒ Rückfall.
 */
export function buildBranchName({ template, vars, taskId, taken }: BranchNameInput): BranchNameResult {
  const fallback = `${BRANCH_PREFIX}${taskId}`;
  const takenSet = new Set(taken ?? []);
  if (template.trim() === DEFAULT_BRANCH_TEMPLATE) return { name: fallback };

  let slug: string;
  try {
    slug = slugify(renderTemplate(template, vars as unknown as Record<string, unknown>));
  } catch (error) {
    return { name: fallback, fallbackReason: error instanceof Error ? error.message : String(error) };
  }
  if (!slug) return { name: fallback, fallbackReason: "Die Vorlage ergibt einen leeren Namen" };

  const isTaken = (candidate: string): boolean => takenSet.has(candidate) || takenSet.has(candidate.slice(0, MAX_BRANCH_LENGTH));
  const trim = (value: string, max: number): string => value.slice(0, max).replace(/-+$/, "");

  const base = BRANCH_PREFIX + slug;
  let name = trim(base, MAX_BRANCH_LENGTH);
  if (isTaken(base) || isTaken(name)) {
    const id = idTail(taskId);
    let free: string | undefined;
    for (const length of [8, 12, id.length]) {
      const suffix = `-${id.slice(-length)}`;
      const candidate = trim(base, MAX_BRANCH_LENGTH - suffix.length) + suffix;
      if (!isTaken(candidate)) {
        free = candidate;
        break;
      }
    }
    if (!free) return { name: fallback, fallbackReason: "Branch-Name bereits vergeben" };
    name = free;
  }
  const invalid = checkRefFormat(name);
  if (invalid || name === BRANCH_PREFIX) return { name: fallback, fallbackReason: `Ungültiger Branch-Name „${name}“: ${invalid ?? "leer"}` };
  return { name };
}
