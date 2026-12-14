/** Fehler des GitLab-Issues-Plugins. Die Meldung ist für Menschen gedacht und enthält nie das Token. */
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

export interface ProjectRef {
  /** Voller Projektpfad `gruppe/untergruppe/projekt` (mindestens zwei Segmente) */
  path: string;
}

export interface IssueRef extends ProjectRef {
  /** Projektinterne Nummer (`iid`) */
  number: number;
}

const NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?$/;
/** Namespace mit bis zu 20 Untergruppen plus Projekt. */
const MAX_SEGMENTS = 21;

function parsePath(text: string, what: string): ProjectRef {
  const parts = text.split("/");
  if (parts.length < 2 || parts.length > MAX_SEGMENTS) throw new TrackerError(`${what} muss die Form gruppe/projekt (auch verschachtelt: gruppe/untergruppe/projekt) haben`);
  for (const part of parts) {
    if (!NAME.test(part) || /\.(?:git|atom)$/.test(part)) throw new TrackerError(`${what} enthält einen ungültigen Namespace oder Projektnamen`);
  }
  return { path: parts.join("/") };
}

/** `project` ist der Projektpfad `gruppe/projekt` oder `gruppe/untergruppe/projekt`. */
export function parseProject(project: string): ProjectRef {
  return parsePath(project, "project");
}

/** `externalId` ist `gruppe/projekt#nummer` (Nummer: positive ganze Zahl ohne führende Null; Gruppen dürfen verschachtelt sein). */
export function parseExternalId(externalId: string): IssueRef {
  const hash = externalId.lastIndexOf("#");
  if (hash < 0) throw new TrackerError("externalId muss die Form gruppe/projekt#nummer haben");
  const number = externalId.slice(hash + 1);
  if (!/^[1-9][0-9]{0,9}$/.test(number)) throw new TrackerError("externalId enthält keine gültige Issue-Nummer (positive ganze Zahl)");
  return { ...parsePath(externalId.slice(0, hash), "externalId"), number: Number(number) };
}

export function formatExternalId(ref: ProjectRef, number: number): string {
  return `${ref.path}#${number}`;
}

/** Höchstzahl Nummern, die `parseBlockedBy` liefert. */
const MAX_BLOCKED_BY = 50;

/**
 * Nummern aus Zeilen `Blocked by: #12, #15` im Ticket-Text (Entscheidung 0041, Abschnitt 4). Nur am Zeilenanfang (Groß-/Kleinschreibung
 * egal), nur Nummern desselben Projekts (`#n`; Angaben wie `andere/projekt#3` und alles andere werden übergangen). Ohne Doppelte, höchstens 50.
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
