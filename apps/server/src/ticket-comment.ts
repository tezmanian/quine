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

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Maskiert außerhalb von Code: `@` bekommt einen Zero-Width Space, HTML-Kommentar-Zeichen werden ersetzt. */
function mask(text: string): string {
  return text.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;").replaceAll("@", `@${ZWSP}`);
}

/** Index des nächsten Backtick-Laufs genau der Länge `n` ab `from`, sonst -1. */
function findRun(line: string, from: number, n: number): number {
  let j = from;
  while (j < line.length) {
    if (line[j] !== "`") {
      j++;
      continue;
    }
    let m = 1;
    while (line[j + m] === "`") m++;
    if (m === n) return j;
    j += m;
  }
  return -1;
}

/** Eine Zeile: Inline-Code (Backtick-Läufe gleicher Länge in derselben Zeile) bleibt unverändert, der Rest wird maskiert. */
function neutralizeLine(line: string): string {
  let out = "";
  let plain = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i] as string;
    if (ch === "\\") {
      // Maskierte Zeichen (auch ein Backtick) beginnen keinen Code.
      plain += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let n = 1;
      while (line[i + n] === "`") n++;
      const close = findRun(line, i + n, n);
      if (close >= 0) {
        out += mask(plain) + line.slice(i, close + n);
        plain = "";
        i = close + n;
        continue;
      }
      plain += line.slice(i, i + n);
      i += n;
      continue;
    }
    plain += ch;
    i++;
  }
  return out + mask(plain);
}

/** Schließt der Zaun `open` (Zeichen und Länge) in dieser Zeile? */
function closesFence(line: string, open: string): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return m !== null && (m[1] as string)[0] === open[0] && (m[1] as string).length >= open.length;
}

/**
 * Entschärft Text, den ein Agent geschrieben hat (er hat fremden Issue-Text gelesen):
 * - nach jedem `@` kommt ein Zero-Width Space, damit niemand benachrichtigt wird;
 * - `<!--` und `-->` werden maskiert, damit keine HTML-Kommentare (und keine gefälschte Markierung) entstehen.
 * Ausgenommen sind Inline-Code in Backticks (in einer Zeile) und geschlossene Code-Blöcke (``` oder ~~~): Dort bleibt der Text
 * unverändert, weil er auf GitHub als Code erscheint (kein Link, keine Benachrichtigung, kein HTML-Kommentar).
 * Ein nicht geschlossener Zaun würde auf GitHub den Rest des Kommentars samt Markierung verschlucken; er wird mit einem Zero-Width Space entwertet.
 */
export function neutralize(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const m = FENCE_OPEN.exec(line);
    // Backtick-Zäune dürfen in der Infozeile keinen Backtick haben, sonst ist es Inline-Code.
    const fence = m && !((m[1] as string)[0] === "`" && (m[2] as string).includes("`")) ? (m[1] as string) : undefined;
    if (fence === undefined) {
      out.push(neutralizeLine(line));
      continue;
    }
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (closesFence(lines[j] as string, fence)) {
        end = j;
        break;
      }
    }
    if (end < 0) {
      out.push(`${ZWSP}${neutralizeLine(line)}`);
      continue;
    }
    out.push(...lines.slice(i, end + 1));
    i = end;
  }
  return out.join("\n");
}

const oneLine = (item: string): string => neutralize(item).replace(/\s*\n\s*/g, " ").trim();

function list(items: string[], numbered: boolean): string {
  const lines = items.map(oneLine).filter((s) => s !== "");
  if (lines.length === 0) return "–";
  return lines.map((s, i) => (numbered ? `${i + 1}. ${s}` : `- ${s}`)).join("\n");
}

/** Anleitung zur Entscheidung im Ticket (nur bei Trackern mit `listComments` und `listLabelEvents`). */
export const LABEL_INSTRUCTIONS = [
  "### Entscheiden im Ticket",
  "",
  "Freigeben: Label `quine:freigeben` setzen. Ablehnen: erst einen Kommentar mit dem Grund schreiben, dann Label `quine:ablehnen` setzen.",
  "",
  "Es zählt nur ein Label, das nach diesem Kommentar gesetzt wird. Labels setzen kann man auf GitHub ab Triage-Rechten: Wer in Quine ein Konto mit passendem GitHub-Login hat, braucht das Recht zum Freigeben im Projekt (gesperrte Konten dürfen nichts). Für alle anderen gilt: Ohne weitere Einschränkung darf jeder mit diesem Recht freigeben; ist `approvers` in der Plugin-Konfiguration gesetzt, zählen nur diese Logins. Für ältere Pläne gilt nur die Freigabe in der Web-UI.",
].join("\n");

/** Kommentar mit dem Plan zur Freigabe. Reine Funktion; Länge höchstens `MAX_COMMENT`, Kopf, Link und Markierung bleiben immer. */
/** Hinweis im nachgeholten Plan-Kommentar (der Plan stammt aus der Zeit vor den Plan-Kommentaren oder der Kommentar ging verloren). */
export const LATE_PLAN_NOTE = "Dieser Plan wurde nachträglich gesendet; Labels, die vorher gesetzt wurden, gelten nicht – Entscheidung bitte neu setzen.";

/** `clarified`: Plan beruht auf einer Klärung im Ticket; `lateNote`: zusätzlicher Absatz nach der Überschrift (nachgeholter Kommentar). */
/** Schritt mit Repo-Angabe am Anfang: `[web, api] Text` (Entscheidung 0039); Ergebnis: IDs der genannten Repos */
export function stepRepos(step: string): string[] {
  const m = /^\s*\[([a-z0-9-]{1,20}(?:\s*,\s*[a-z0-9-]{1,20})*)\]/.exec(step);
  return m === null ? [] : (m[1] as string).split(",").map((s) => s.trim());
}

/** Dateien und Schritte je Repo (Abschnitte); Dateien ohne bekannten Präfix stehen unter „Sonstige“. Nur bei Projekten mit mehreren Repos. */
export function repoSections(plan: Pick<Plan, "steps" | "files">, repos: readonly string[]): string {
  const sections: string[] = [];
  const rest: string[] = [];
  for (const id of repos) {
    const files = plan.files.filter((f) => f.startsWith(`${id}:`)).map((f) => f.slice(id.length + 1));
    const steps = plan.steps.map((s, i) => (stepRepos(s).includes(id) ? i + 1 : 0)).filter((n) => n > 0);
    if (files.length === 0 && steps.length === 0) continue;
    sections.push(`#### Repo \`${id}\`\n\nSchritte: ${steps.length === 0 ? "–" : steps.join(", ")}\n\nDateien:\n${list(files, false)}`);
  }
  for (const f of plan.files) if (!repos.some((id) => f.startsWith(`${id}:`))) rest.push(f);
  if (rest.length > 0) sections.push(`#### Sonstige\n\n${list(rest, false)}`);
  return sections.join("\n\n");
}

export function planComment(plan: Plan, task: Pick<Task, "id">, webPublicUrl: string, labelDecision = false, reviews = "", clarified = false, lateNote = "", repos: readonly string[] = [], owners = ""): string {
  const url = `${webPublicUrl.replace(/\/+$/, "")}/tasks/${task.id}`;
  // Hat die Planprüfung den Plan automatisch freigegeben (Entscheidung 0029 C), gibt es nichts mehr zu entscheiden.
  const byReviewers = plan.approval?.by === "system" && plan.approval.decision === "approved";
  const title = byReviewers ? "## Plan, freigegeben durch Prüfer\n\n" : "## Plan zur Freigabe\n\n";
  const head = lateNote === "" ? title : `${title}${neutralize(lateNote)}\n\n`;
  const approvalNote = byReviewers ? `\n\nFreigegeben durch Prüfer (${oneLine(plan.approval?.comment ?? "")}).` : "";
  const clarifiedNote = clarified ? "\n\nDer Plan beruht auf der Klärung (Rückfragen und Antworten) in den Kommentaren oben; der Verlauf steht auch in der Web-UI." : "";
  const tail = `${approvalNote}${clarifiedNote}${labelDecision && !byReviewers ? `\n\n${LABEL_INSTRUCTIONS}` : ""}\n\nAufgabe in der Web-UI: ${url}\n\n${marker("plan", task.id, plan.id)}`;
  const summary = neutralize(plan.summary).trim();
  const content = [
    `### Zusammenfassung\n\n${summary === "" ? "–" : summary}`,
    `### Schritte\n\n${list(plan.steps, true)}`,
    `### Betroffene Dateien\n\n${repos.length > 0 ? repoSections(plan, repos) || "–" : list(plan.files, false)}`,
    `### Tests\n\n${list(plan.tests, false)}`,
    `### Risiken\n\n${list(plan.risks, false)}`,
    ...(reviews.trim() === "" ? [] : [`### Bewertungen der Prüfer\n\n${reviews}`]),
    // `owners` baut `Owners.sectionOf` selbst entschärft (Logins nur als Code, Erwähnungen nur für geprüfte Logins)
    ...(owners.trim() === "" ? [] : [owners]),
  ].join("\n\n");
  if (head.length + content.length + tail.length <= MAX_COMMENT) return `${head}${content}${tail}`;
  const note = `\n\n${PLAN_TRUNCATED_NOTE}`;
  let cut = content.slice(0, Math.max(0, MAX_COMMENT - head.length - tail.length - note.length));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1); // keine halbe Surrogat-Paarung
  return `${head}${cut}${note}${tail}`;
}
