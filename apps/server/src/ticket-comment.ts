import type { Plan, Task } from "@quine/plugin-sdk";

/** Höchstlänge eines Kommentars, den Quine ins Ticket schreibt (Zeichen). */
export const MAX_COMMENT = 60_000;
export const PLAN_TRUNCATED_NOTE = "[gekürzt, vollständiger Plan in der Web-UI]";

const ZWSP = "\u200B";

/** Unsichtbare Markierung am Ende jedes Kommentars von Quine: `<!-- quine:<art> task=<taskId> [plan=<planId>] -->`. */
export function marker(art: string, taskId: string, planId?: string): string {
  return `<!-- quine:${art} task=${taskId}${planId === undefined ? "" : ` plan=${planId}`} -->`;
}

/** Hängt die Markierung an den Text; der Text muss vorher entschärft sein (siehe `neutralize`). */
export function withMarker(text: string, art: string, taskId: string, planId?: string): string {
  return `${text}\n\n${marker(art, taskId, planId)}`;
}

/**
 * Entschärft Text, den ein Agent geschrieben hat (er hat fremden Issue-Text gelesen):
 * - nach jedem `@` kommt ein Zero-Width Space, damit niemand benachrichtigt wird;
 * - `<!--` und `-->` werden maskiert, damit keine HTML-Kommentare (und keine gefälschte Markierung) entstehen.
 */
export function neutralize(text: string): string {
  return text.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;").replaceAll("@", `@${ZWSP}`);
}

const oneLine = (item: string): string => neutralize(item).replace(/\s*\n\s*/g, " ").trim();

function list(items: string[], numbered: boolean): string {
  const lines = items.map(oneLine).filter((s) => s !== "");
  if (lines.length === 0) return "–";
  return lines.map((s, i) => (numbered ? `${i + 1}. ${s}` : `- ${s}`)).join("\n");
}

/** Kommentar mit dem Plan zur Freigabe. Reine Funktion; Länge höchstens `MAX_COMMENT`, Kopf, Link und Markierung bleiben immer. */
export function planComment(plan: Plan, task: Pick<Task, "id">, webPublicUrl: string): string {
  const url = `${webPublicUrl.replace(/\/+$/, "")}/tasks/${task.id}`;
  const head = "## Plan zur Freigabe\n\n";
  const tail = `\n\nAufgabe in der Web-UI: ${url}\n\n${marker("plan", task.id, plan.id)}`;
  const summary = neutralize(plan.summary).trim();
  const content = [
    `### Zusammenfassung\n\n${summary === "" ? "–" : summary}`,
    `### Schritte\n\n${list(plan.steps, true)}`,
    `### Betroffene Dateien\n\n${list(plan.files, false)}`,
    `### Tests\n\n${list(plan.tests, false)}`,
    `### Risiken\n\n${list(plan.risks, false)}`,
  ].join("\n\n");
  if (head.length + content.length + tail.length <= MAX_COMMENT) return `${head}${content}${tail}`;
  const note = `\n\n${PLAN_TRUNCATED_NOTE}`;
  let cut = content.slice(0, Math.max(0, MAX_COMMENT - head.length - tail.length - note.length));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1); // keine halbe Surrogat-Paarung
  return `${head}${cut}${note}${tail}`;
}
