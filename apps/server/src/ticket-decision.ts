import type { TrackerComment, TrackerLabelEvent, TrackerProvider } from "@quine/plugin-sdk";
import { neutralize } from "./ticket-comment.js";

/** Labels, mit denen man im Ticket entscheidet. Quine setzt sie nie selbst (Entscheidung 0018). */
export const LABEL_APPROVE = "quine:freigeben";
export const LABEL_REJECT = "quine:ablehnen";
export const DECISION_LABELS: readonly string[] = [LABEL_APPROVE, LABEL_REJECT];

/** Label für den Neustart einer Aufgabe in `failed` oder `cancelled` (Entscheidung 0025). Quine setzt es nie selbst. */
export const LABEL_RESTART = "quine:neustart";

/**
 * Schalter-Label: pausiert die Aufgabe, solange es am Issue steht (Entfernen setzt fort). Quine setzt und entfernt es nie; es ist
 * kein Status-Label und nicht in `CONTROL_LABELS` (es bleibt als Schalter stehen), `statusLabelMatches` übergeht es.
 */
export const LABEL_PAUSE = "quine:pause";

/** Höchstlänge des Hinweises beim Neustart (fremde Eingabe, landet im Prompt des neuen Plans). */
export const MAX_RESTART_NOTE = 20_000;

/** Präfix der Status-Labels, die der Tracker-Adapter setzt (`quine:<status>`). */
export const STATUS_LABEL_PREFIX = "quine:";

export const CONTROL_LABELS: readonly string[] = [LABEL_APPROVE, LABEL_REJECT, LABEL_RESTART];

/**
 * Passt das Status-Label im Ticket zum Status? Unter den Labels mit Präfix `quine:` (ohne die Labels zum Entscheiden) muss genau
 * `quine:<status>` stehen und kein anderes Status-Label. Fremde Labels und `quine-prio:*` zählen nicht.
 */
export function statusLabelMatches(labels: readonly string[], status: string): boolean {
  const own = labels.filter((l) => l.startsWith(STATUS_LABEL_PREFIX) && !CONTROL_LABELS.includes(l) && l !== LABEL_PAUSE);
  return own.length === 1 && own[0] === `${STATUS_LABEL_PREFIX}${status}`;
}

/** Höchstlänge des Ablehnungsgrundes (fremde Eingabe, landet im Prompt des nächsten Plans). */
export const MAX_REASON = 10_000;

export const NO_REASON_HINT = "Bitte zuerst den Grund als Kommentar schreiben, dann das Label erneut setzen.";

/** Tracker, der Freigabe per Label unterstützt. */
export type LabelDecisionTracker = TrackerProvider & Required<Pick<TrackerProvider, "listComments" | "listLabelEvents">>;

export function supportsLabelDecision(tracker: TrackerProvider): tracker is LabelDecisionTracker {
  return typeof tracker.listComments === "function" && typeof tracker.listLabelEvents === "function";
}

/**
 * Liest `approvers` aus der Konfiguration des Tracker-Plugins. Fehlt der Wert: leere Liste (jeder darf).
 * Ungültig (kein Array aus Strings): `undefined`, dann darf niemand.
 */
export function parseApprovers(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  if (!value.every((v) => typeof v === "string" && v.trim() !== "")) return undefined;
  return (value as string[]).map((v) => v.trim().toLowerCase());
}

/** Liest `requesters` (wer Quine Aufgaben geben darf) wie `parseApprovers`: fehlt der Wert: leer (jeder); ungültig: `undefined` (niemand). */
export const parseRequesters = parseApprovers;

/**
 * Wer hat das Label zuletzt gesetzt? Zählt das jüngste Ereignis des Labels (bei Gleichstand das spätere im Array) und nur, wenn es
 * `added` ist. Kein Ereignis oder jüngstes `removed` (Labelstand und Ereignis-API widersprechen sich): `undefined`, „noch nicht abrufbar“.
 */
export function latestAddedBy(events: TrackerLabelEvent[], label: string): { actor: string; at: string } | undefined {
  let latest: TrackerLabelEvent | undefined;
  for (const e of events) {
    if (e.label !== label) continue;
    if (latest === undefined || Date.parse(e.at) >= Date.parse(latest.at)) latest = e;
  }
  return latest?.action === "added" ? { actor: latest.actor, at: latest.at } : undefined;
}

/**
 * Wer hat das Label nach `after` (strikt später) zuletzt gesetzt? Wie `latestAddedBy`, aber nur Ereignisse nach `after` zählen;
 * ein älteres `added` genügt nicht (das Label stand schon vorher). Kein Treffer: `undefined`.
 */
export function latestAddedAfter(events: TrackerLabelEvent[], label: string, after: string): { actor: string; at: string } | undefined {
  const from = Date.parse(after);
  return latestAddedBy(events.filter((e) => Date.parse(e.at) > from), label);
}

/** Kommentar an ein Issue, dessen Annahme-Label jemand ohne Berechtigung gesetzt hat. Bewusst mit @. */
export const deniedIntakeComment = (login: string): string => `@${safeLogin(login)} darf Quine keine Aufgaben geben.`;

/** Leere Liste: jeder; sonst nur gelistete Logins (ohne Beachtung der Schreibweise). `undefined` (ungültige Konfiguration): niemand. */
export function mayDecide(approvers: string[] | undefined, login: string): boolean {
  if (approvers === undefined) return false;
  if (login === "") return false;
  return approvers.length === 0 || approvers.includes(login.toLowerCase());
}

export interface Decision {
  label: string;
  actor: string;
  at: string;
}

/**
 * Welche Entscheidung gilt? Je gesetztem Label zählt dessen jüngstes Ereignis ab `planAt`, und nur wenn es `added` ist.
 * Gelten beide Labels, gewinnt das jüngere (bei Gleichstand das Ablehnen, die vorsichtigere Wahl).
 * `unseen`: Labels, zu denen es gar kein Ereignis gibt (die API hinkt hinterher); sie werden nicht entfernt, der nächste Durchlauf versucht es erneut.
 */
export function pickDecision(events: TrackerLabelEvent[], planAt: string, present: string[]): { winner?: Decision; unseen: string[] } {
  const from = Date.parse(planAt);
  const candidates: Decision[] = [];
  const unseen: string[] = [];
  for (const label of present) {
    const own = events.filter((e) => e.label === label);
    if (own.length === 0) {
      unseen.push(label);
      continue;
    }
    let latest: TrackerLabelEvent | undefined;
    for (const e of own) {
      if (Date.parse(e.at) < from) continue;
      if (latest === undefined || Date.parse(e.at) >= Date.parse(latest.at)) latest = e;
    }
    if (latest?.action === "added") candidates.push({ label, actor: latest.actor, at: latest.at });
  }
  let winner: Decision | undefined;
  for (const c of candidates) {
    const diff = winner === undefined ? 1 : Date.parse(c.at) - Date.parse(winner.at);
    if (diff > 0 || (diff === 0 && c.label === LABEL_REJECT)) winner = c;
  }
  return { ...(winner ? { winner } : {}), unseen };
}

/** Ein Kommentar von Quine trägt eine Markierung `<!-- quine:`. */
export const hasQuineMarker = (body: string): boolean => /<!--\s*quine:/i.test(body);

/**
 * Kommentar eines Logins im Zeitfenster [from, until] (beide Grenzen eingeschlossen): der jüngste nichtleere ohne Quine-Markierung,
 * auf `max` Zeichen gekürzt. `undefined`, wenn es keinen gibt.
 */
function latestComment(comments: TrackerComment[], login: string, from: number, until: number, max: number): string | undefined {
  const wanted = login.toLowerCase();
  let latest: TrackerComment | undefined;
  for (const c of comments) {
    if (c.author.toLowerCase() !== wanted || hasQuineMarker(c.body) || c.body.trim() === "") continue;
    const at = Date.parse(c.createdAt);
    if (at < from || at > until) continue;
    if (latest === undefined || at >= Date.parse(latest.createdAt)) latest = c;
  }
  if (!latest) return undefined;
  let text = latest.body.trim();
  if (text.length > max) {
    text = text.slice(0, max);
    if (/[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1); // keine halbe Surrogat-Paarung
  }
  return text;
}

/**
 * Ablehnungsgrund: der jüngste Kommentar desselben Logins ab `planAt`, ohne Quine-Markierung, auf `MAX_REASON` Zeichen begrenzt.
 * `undefined`, wenn es keinen (nichtleeren) gibt.
 */
export function rejectionReason(comments: TrackerComment[], login: string, planAt: string, max: number = MAX_REASON): string | undefined {
  return latestComment(comments, login, Date.parse(planAt), Number.POSITIVE_INFINITY, max);
}

/**
 * Vorgabe bei der Freigabe per Label: der jüngste Kommentar des Freigebenden (ohne Beachtung der Schreibweise) im Fenster
 * `planAt` … `labelAt`, beide Grenzen eingeschlossen (die API kennt nur Sekunden): vor oder mit dem Label, nie danach, und nur zum
 * aktuellen Plan. Ohne Quine-Markierung, auf `max` Zeichen gekürzt. `undefined`, wenn es keinen gibt.
 */
export function approvalNote(comments: TrackerComment[], login: string, planAt: string, labelAt: string, max: number = MAX_REASON): string | undefined {
  const until = Date.parse(labelAt);
  return latestComment(comments, login, Date.parse(planAt), Number.isNaN(until) ? Number.NEGATIVE_INFINITY : until, max);
}

/**
 * Neustart per Label (Entscheidung 0025): Gilt das Label? Nur ein `added`-Ereignis nach dem letzten Statuswechsel (`statusAt`, Zeitpunkt aus
 * dem Server) zählt. `unseen`: Das Label hängt, aber es gibt kein Ereignis (die API hinkt hinterher).
 */
export function pickRestart(events: TrackerLabelEvent[], statusAt: string): { winner?: Decision; unseen: boolean } {
  const { winner, unseen } = pickDecision(events, statusAt, [LABEL_RESTART]);
  return { ...(winner ? { winner } : {}), unseen: unseen.length > 0 };
}

/**
 * Hinweis beim Neustart: der jüngste Kommentar desselben Logins nach dem Ende, entschärft (kein `@`, keine Markierung, kein HTML-Kommentar)
 * und auf `MAX_RESTART_NOTE` Zeichen begrenzt. `undefined`, wenn es keinen gibt.
 */
export function restartNote(comments: TrackerComment[], login: string, endedAt: string): string | undefined {
  const raw = rejectionReason(comments, login, endedAt, MAX_RESTART_NOTE);
  if (raw === undefined) return undefined;
  let text = neutralize(raw);
  if (text.length > MAX_RESTART_NOTE) {
    text = text.slice(0, MAX_RESTART_NOTE);
    if (/[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
  }
  return text;
}

/** Login für `@…` im Kommentar: nur Zeichen, die in GitHub-Logins vorkommen. */
export const safeLogin = (login: string): string => login.replace(/[^A-Za-z0-9_\-[\]]/g, "");
