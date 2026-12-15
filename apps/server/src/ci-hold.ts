import type { Logger, Project, Task } from "@quine/plugin-sdk";
import type { TrackerRegistry } from "./intake.js";
import { withMarker } from "./ticket-comment.js";

/**
 * CI-Dateien zurückgehalten (Entscheidung 0045): Der Worker hat Änderungen des Agenten an `.github/workflows/**`, `.gitlab-ci.yml` oder
 * `.gitlab/ci/**` nicht committet und als Vorschlag gemeldet. Dieses Modul baut den Text (Abschnitt im PR-Text, Kommentar im PR bzw. Ticket)
 * und schreibt die Meldung ins Ticket. Der Diff ist fremder Text (vom Agenten verursacht): Er steht nur in einem Block mit Zaun, der länger
 * ist als jede Backtick-Folge im Diff, und ist auf 20 KB begrenzt (der Worker hat ihn schon auf Secrets geprüft).
 */

/** Titel der Meldung am Lauf, im PR und im Ticket */
export const CI_HELD_TITLE = "CI-Dateien zurückgehalten";

/** Obergrenze des Diffs im Text (Zeichen, ca. 20 KB); der Rest steht im Lauf-Protokoll */
export const CI_DIFF_MAX = 20_000;

export interface CiProposalInput {
  files: readonly string[];
  diff: string;
  truncated: boolean;
  note?: string | undefined;
}

/** Zaun aus Backticks, länger als jede Backtick-Folge im Text (mindestens 3) */
export function fenceFor(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

const cleanPath = (p: string): string => p.replace(/[\u0000-\u001f\u007f\u2028\u2029`]/g, "?").slice(0, 200);

/** Markdown-Abschnitt „CI-Dateien zurückgehalten“: Dateien, Hinweis und der Vorschlag als Diff-Block */
export function ciHeldSection(proposal: CiProposalInput, heading = "##"): string {
  const files = proposal.files.slice(0, 50);
  const parts: string[] = [
    `${heading} ${CI_HELD_TITLE}`,
    "",
    "Quine hat Änderungen an CI-Dateien nicht committet (`ci.allowChanges` = `off`). Der Vorschlag steht unten; bitte prüfen und selbst übernehmen.",
    "",
    ...files.map((f) => `- \`${cleanPath(f)}\``),
  ];
  if (proposal.files.length > files.length) parts.push(`- … und ${proposal.files.length - files.length} weitere`);
  let diff = proposal.diff;
  let truncated = proposal.truncated;
  if (diff.length > CI_DIFF_MAX) {
    diff = diff.slice(0, CI_DIFF_MAX);
    truncated = true;
  }
  if (proposal.note !== undefined && proposal.note.trim() !== "") parts.push("", cleanNote(proposal.note));
  if (diff.trim() !== "") {
    const fence = fenceFor(diff);
    parts.push("", `${fence}diff`, diff.replace(/\n$/, ""), fence);
    if (truncated) parts.push("", "Der Diff ist gekürzt; der vollständige Diff steht im Lauf-Protokoll.");
  }
  return parts.join("\n");
}

const cleanNote = (text: string): string => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/[<>@`]/g, "'").trim().slice(0, 500);

export interface CiHoldDeps {
  trackers: Pick<TrackerRegistry, "get">;
  log: Logger;
}

/** Meldung „CI-Dateien zurückgehalten“ am Ticket (und ohne PR mit dem Vorschlag); je Aufgabe und Commit höchstens einmal */
export class CiHoldReports {
  private readonly done = new Set<string>();

  constructor(private readonly deps: CiHoldDeps) {}

  async report(input: { task: Task; project: Project; commit: string; proposal: CiProposalInput; hasPullRequest: boolean }): Promise<void> {
    const key = `${input.task.id}:${input.commit}`;
    if (this.done.has(key)) return;
    const externalId = input.task.source.kind === "tracker" ? input.task.source.externalId : undefined;
    const tracker = input.project.trackerPlugin ? this.deps.trackers.get(input.project.trackerPlugin) : undefined;
    if (!tracker || externalId === undefined) {
      this.done.add(key);
      return;
    }
    const names = input.proposal.files.slice(0, 5).map((f) => `\`${cleanPath(f)}\``).join(", ");
    const text = input.hasPullRequest
      ? `${CI_HELD_TITLE}: ${names}${input.proposal.files.length > 5 ? ", …" : ""}. Der Vorschlag steht im Pull Request; bitte prüfen und selbst übernehmen.`
      : ciHeldSection(input.proposal, "###");
    try {
      await tracker.comment(externalId, withMarker(text, "ci-held", input.task.id));
      this.done.add(key);
    } catch (error) {
      this.deps.log.warn("Meldung zu zurückgehaltenen CI-Dateien konnte nicht ins Ticket geschrieben werden", { taskId: input.task.id, message: error instanceof Error ? error.message : String(error) });
    }
  }
}
