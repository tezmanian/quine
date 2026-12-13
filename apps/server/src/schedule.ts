import type { JobKind } from "./scheduler.js";

/**
 * Betriebszeiten je Projekt (`schedule.*`): reine Funktionen ohne Uhr (die Zeit kommt als Parameter) und ohne Datenbank.
 *
 * Grammatik von `schedule.windows` (eine Zeile je Fenster; `#` beginnt einen Kommentar, leere Zeilen werden übersprungen):
 *
 *     [Tage] HH:MM-HH:MM
 *
 * - Tage: Liste mit Komma, jeder Eintrag ein Tag oder ein Bereich (`Mo-Fr`, `Sa,So`, `Fr-Mo` über das Wochenende), deutsch oder
 *   englisch (`Mo`/`Mon`, `Di`/`Tue`, `Mi`/`Wed`, `Do`/`Thu`, `Fr`/`Fri`, `Sa`/`Sat`, `So`/`Sun`). Ohne Tage gilt das Fenster täglich.
 * - Uhrzeit 00:00 bis 24:00 (24:00 nur als Ende). Liegt das Ende vor dem Beginn (`22:00-06:00`), reicht das Fenster über Mitternacht
 *   und gehört zum Tag des Beginns.
 * - Eine leere Liste bedeutet: immer offen.
 *
 * Sommerzeit: Die Fenster gelten in der Wandzeit der Zeitzone. Eine übersprungene Stunde (Frühjahr) wandert nach vorn: Ein Beginn in ihr
 * gilt ab dem Zeitpunkt der Umstellung. Eine doppelte Stunde (Herbst) zählt einmal: Ein Beginn in ihr gilt ab dem ersten Auftreten,
 * und ein Fenster ist in beiden Durchläufen offen.
 */

export const SCHEDULE_APPLY_TO = ["both", "plan", "build"] as const;
export type ScheduleApplyTo = (typeof SCHEDULE_APPLY_TO)[number];
export type SchedulePhase = "plan" | "build";

export const MAX_SCHEDULE_WINDOWS = 50;
export const MAX_SCHEDULE_WINDOWS_LENGTH = 2000;

/** Ein Fenster: Wochentage (0 = Montag … 6 = Sonntag) und Minuten seit Mitternacht (0..1440) */
export interface ScheduleWindow {
  days: readonly number[];
  startMin: number;
  endMin: number;
}

/** Aufgelöste Betriebszeit eines Projekts */
export interface ScheduleConfig {
  windows: readonly ScheduleWindow[];
  /** IANA-Name; gültig oder leer (= Zeitzone des Servers) */
  timezone: string;
  applyTo: ScheduleApplyTo;
}

const DAY_NAMES: Record<string, number> = {
  mo: 0, mon: 0, montag: 0, monday: 0,
  di: 1, tue: 1, dienstag: 1, tuesday: 1,
  mi: 2, wed: 2, mittwoch: 2, wednesday: 2,
  do: 3, thu: 3, donnerstag: 3, thursday: 3,
  fr: 4, fri: 4, freitag: 4, friday: 4,
  sa: 5, sat: 5, samstag: 5, saturday: 5,
  so: 6, sun: 6, sonntag: 6, sunday: 6,
};

const LINE = /^(?:(.+?)\s+)?(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;

export interface WindowError {
  /** Zeilennummer ab 1 */
  line: number;
  message: string;
}

function parseDays(text: string): number[] | string {
  const days = new Set<number>();
  for (const raw of text.split(",")) {
    const part = raw.trim();
    if (part === "") return "Leerer Eintrag in der Tageliste";
    const range = part.split(/\s*-\s*/);
    if (range.length > 2) return `Ungültiger Tag: ${JSON.stringify(part.slice(0, 20))}`;
    const from = DAY_NAMES[range[0]!.toLowerCase()];
    const to = range.length === 2 ? DAY_NAMES[range[1]!.toLowerCase()] : from;
    if (from === undefined || to === undefined) return `Ungültiger Tag: ${JSON.stringify(part.slice(0, 20))}`;
    for (let d = from; ; d = (d + 1) % 7) {
      days.add(d);
      if (d === to) break;
    }
  }
  return [...days].sort((a, b) => a - b);
}

/** Zerlegt den Text; liefert die gültigen Fenster und die Fehler je Zeile. */
export function parseWindowsDetailed(text: string): { windows: ScheduleWindow[]; errors: WindowError[] } {
  const windows: ScheduleWindow[] = [];
  const errors: WindowError[] = [];
  for (const [index, source] of text.split(/\r?\n/).entries()) {
    const line = index + 1;
    const trimmed = source.replace(/#.*$/, "").trim();
    if (trimmed === "") continue;
    const m = LINE.exec(trimmed);
    if (!m) {
      errors.push({ line, message: `Erwartet wird „[Tage] HH:MM-HH:MM“, z. B. „Mo-Fr 08:00-18:00“ (gefunden: ${JSON.stringify(trimmed.slice(0, 40))})` });
      continue;
    }
    const [, dayText, h1, m1, h2, m2] = m;
    const startMin = Number(h1) * 60 + Number(m1);
    const endMin = Number(h2) * 60 + Number(m2);
    if (Number(h1) > 23 || Number(m1) > 59 || Number(m2) > 59 || Number(h2) > 24 || endMin > 1440) {
      errors.push({ line, message: "Ungültige Uhrzeit (00:00 bis 23:59, als Ende auch 24:00)" });
      continue;
    }
    if (startMin === endMin) {
      errors.push({ line, message: "Beginn und Ende dürfen nicht gleich sein (ganzer Tag: 00:00-24:00)" });
      continue;
    }
    const days = dayText === undefined ? [0, 1, 2, 3, 4, 5, 6] : parseDays(dayText);
    if (typeof days === "string") {
      errors.push({ line, message: days });
      continue;
    }
    windows.push({ days, startMin, endMin });
  }
  return { windows, errors };
}

/** Fenster aus dem Text; Zeilen mit Fehlern werden übersprungen (die Einstellung prüft vorher mit `validateWindows`). */
export function parseWindows(text: string): ScheduleWindow[] {
  return parseWindowsDetailed(text).windows;
}

/** Prüft den Text: Meldung mit Zeilennummer oder `null`. */
export function validateWindows(text: string): string | null {
  const { windows, errors } = parseWindowsDetailed(text);
  const first = errors[0];
  if (first) return `Zeile ${first.line}: ${first.message}`;
  if (windows.length > MAX_SCHEDULE_WINDOWS) return `Höchstens ${MAX_SCHEDULE_WINDOWS} Fenster je Projekt`;
  return null;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Zeitzone des Servers (in Containern oft UTC) */
export function serverTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Ungültig oder leer → Zeitzone des Servers */
export function resolveTimeZone(tz: string): string {
  const name = tz.trim();
  return name !== "" && isValidTimeZone(name) ? name : serverTimeZone();
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterOf(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formatters.set(tz, f);
  }
  return f;
}

interface Local {
  year: number;
  month: number;
  day: number;
  /** Minuten seit lokaler Mitternacht */
  minute: number;
  /** 0 = Montag */
  weekday: number;
}

function weekdayOf(year: number, month: number, day: number): number {
  return (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
}

function localOf(ms: number, tz: string): Local {
  const get: Record<string, number> = {};
  for (const p of formatterOf(tz).formatToParts(new Date(ms))) if (p.type !== "literal") get[p.type] = Number(p.value);
  const { year = 1970, month = 1, day = 1, hour = 0, minute = 0 } = get;
  return { year, month, day, minute: (hour % 24) * 60 + minute, weekday: weekdayOf(year, month, day) };
}

/** Versatz der Zeitzone zu UTC in ms am Zeitpunkt `ms` */
function offsetAt(ms: number, tz: string): number {
  const get: Record<string, number> = {};
  for (const p of formatterOf(tz).formatToParts(new Date(ms))) if (p.type !== "literal") get[p.type] = Number(p.value);
  const wall = Date.UTC(get.year ?? 1970, (get.month ?? 1) - 1, get.day ?? 1, (get.hour ?? 0) % 24, get.minute ?? 0, get.second ?? 0);
  return wall - Math.floor(ms / 1000) * 1000;
}

/** Wandzeit → UTC (ms). Doppelte Stunde: der frühere Zeitpunkt; übersprungene Stunde: der Zeitpunkt der Umstellung. */
function wallToUtc(year: number, month: number, day: number, minutes: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day, 0, minutes);
  const before = offsetAt(guess - 86_400_000, tz);
  const after = offsetAt(guess + 86_400_000, tz);
  const valid: number[] = [];
  for (const off of new Set([before, after])) {
    const t = guess - off;
    if (offsetAt(t, tz) === off) valid.push(t);
  }
  if (valid.length > 0) return Math.min(...valid);
  // Lücke: Zeitpunkt der Umstellung zwischen den beiden Kandidaten suchen
  let lo = Math.min(guess - before, guess - after);
  let hi = Math.max(guess - before, guess - after);
  const loOffset = offsetAt(lo, tz);
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetAt(mid, tz) === loOffset) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** Ist zum Zeitpunkt `now` ein Fenster offen? Keine Fenster = immer offen. */
export function isOpen(windows: readonly ScheduleWindow[], tz: string, now: Date): boolean {
  if (windows.length === 0) return true;
  const { minute, weekday } = localOf(now.getTime(), resolveTimeZone(tz));
  const previous = (weekday + 6) % 7;
  return windows.some((w) => {
    if (w.startMin < w.endMin) return w.days.includes(weekday) && minute >= w.startMin && minute < w.endMin;
    // über Mitternacht: Beginn am eigenen Tag, Rest am Folgetag
    return (w.days.includes(weekday) && minute >= w.startMin) || (w.days.includes(previous) && minute < w.endMin);
  });
}

/** Beginn des nächsten Fensters nach `now` (Suche über die nächsten 8 lokalen Tage); `undefined`, wenn es keines gibt. */
export function nextOpen(windows: readonly ScheduleWindow[], tz: string, now: Date): Date | undefined {
  const zone = resolveTimeZone(tz);
  const today = localOf(now.getTime(), zone);
  let best: number | undefined;
  for (let offset = 0; offset < 8; offset++) {
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const weekday = (today.weekday + offset) % 7;
    for (const w of windows) {
      if (!w.days.includes(weekday)) continue;
      const start = wallToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), w.startMin, zone);
      if (start > now.getTime() && (best === undefined || start < best)) best = start;
    }
  }
  return best === undefined ? undefined : new Date(best);
}

const PLAN_KINDS: ReadonlySet<JobKind> = new Set<JobKind>(["plan", "plan-review", "answerer"]);

/** Planung = plan, plan-review, answerer; Bau = build (auch Reparaturen), review, learner */
export function phaseOfKind(kind: JobKind): SchedulePhase {
  return PLAN_KINDS.has(kind) ? "plan" : "build";
}

/** Gilt die Betriebszeit für die Phase? */
export function appliesTo(applyTo: ScheduleApplyTo, phase: SchedulePhase): boolean {
  return applyTo === "both" || applyTo === phase;
}

/** Ist die Art `kind` jetzt außerhalb der Betriebszeit (also gesperrt)? */
export function isOutsideHours(config: ScheduleConfig, kind: JobKind, now: Date): boolean {
  return config.windows.length > 0 && appliesTo(config.applyTo, phaseOfKind(kind)) && !isOpen(config.windows, config.timezone, now);
}
