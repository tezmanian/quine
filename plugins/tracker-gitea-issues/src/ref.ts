/** Fehler des Gitea-Issues-Plugins. Die Meldung ist für Menschen gedacht und enthält nie das Token. */
export class TrackerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "TrackerError";
  }
}

/** Die Funktion gibt es bei diesem Projekt nicht: kein Fehler der Anfrage, die Funktion ist aus (der Server erkennt sie am Namen). */
export class UnsupportedError extends TrackerError {
  constructor(message: string, status?: number) {
    super(message, status);
    this.name = "UnsupportedError";
  }
}

export interface RepoRef {
  owner: string;
  repo: string;
}

export interface IssueRef extends RepoRef {
  number: number;
}

const NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?$/;

function parseRepo(text: string, what: string): RepoRef {
  const parts = text.split("/");
  if (parts.length !== 2) throw new TrackerError(`${what} muss die Form owner/name haben`);
  const [owner, repo] = parts as [string, string];
  if (!NAME.test(owner) || !NAME.test(repo) || repo === "." || repo === "..") throw new TrackerError(`${what} enthält einen ungültigen Owner oder Repo-Namen`);
  return { owner, repo };
}

/** `project` ist `owner/name`. */
export function parseProject(project: string): RepoRef {
  return parseRepo(project, "project");
}

/** `externalId` ist `owner/name#nummer` (Nummer: positive ganze Zahl ohne führende Null). */
export function parseExternalId(externalId: string): IssueRef {
  const hash = externalId.indexOf("#");
  if (hash < 0) throw new TrackerError("externalId muss die Form owner/name#nummer haben");
  const number = externalId.slice(hash + 1);
  if (!/^[1-9][0-9]{0,9}$/.test(number)) throw new TrackerError("externalId enthält keine gültige Issue-Nummer (positive ganze Zahl)");
  return { ...parseRepo(externalId.slice(0, hash), "externalId"), number: Number(number) };
}

export function formatExternalId(ref: RepoRef, number: number): string {
  return `${ref.owner}/${ref.repo}#${number}`;
}

/** Höchstzahl Nummern, die `parseBlockedBy` liefert. */
const MAX_BLOCKED_BY = 50;

/**
 * Nummern aus Zeilen `Blocked by: #12, #15` im Ticket-Text (Entscheidung 0041, Abschnitt 4). Nur am Zeilenanfang (Groß-/Kleinschreibung
 * egal), nur Nummern desselben Projekts (`#n`; Angaben wie `andere/repo#3` und alles andere werden übergangen). Ohne Doppelte, höchstens 50.
 */
export function parseBlockedBy(body: string): number[] {
  const out: number[] = [];
  for (const line of body.split(/\r?\n/)) {
    const m = /^Blocked by:[ \t]*(.*)$/i.exec(line);
    if (!m) continue;
    for (const token of (m[1] as string).split(/[\s,;]+/)) {
      const n = /^#([1-9][0-9]{0,9})$/.exec(token);
      if (n && !out.includes(Number(n[1]))) out.push(Number(n[1]));
    }
  }
  return out.slice(0, MAX_BLOCKED_BY);
}

/** Hängt die Zeile `Blocked by: #n` an den Ticket-Text (nach einer Leerzeile, ohne den Text sonst zu ändern). */
export function appendBlockedBy(body: string, number: number): string {
  const line = `Blocked by: #${number}`;
  const trimmed = body.replace(/\s+$/, "");
  return trimmed === "" ? line : `${trimmed}\n\n${line}`;
}
