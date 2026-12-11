import type { Locale } from "./locales";

export interface Format {
  /** `3.12.26, 14:05` bzw. `12/3/26, 2:05 PM` */
  dateTime(at: Date | string | number): string;
  date(at: Date | string | number): string;
  time(at: Date | string | number, withSeconds?: boolean): string;
  number(value: number, maximumFractionDigits?: number): string;
  /** Dauer in Millisekunden als kurze Angabe („2 Min. 5 Sek.“ / „2 min 5 sec“) */
  duration(ms: number): string;
  /** „vor 5 Minuten“ / „5 minutes ago“ (`now` ist der Bezugspunkt) */
  relative(at: Date | string | number, now?: Date): string;
}

const toDate = (at: Date | string | number): Date => (at instanceof Date ? at : new Date(at));

/**
 * Formatierung über `Intl` in der gewählten Sprache. `timeZone` ist Pflicht (keine Abhängigkeit von der Prozess-Zeitzone);
 * `showZone` hängt den Zonennamen („UTC“) an Uhrzeiten, wenn die Zone nur ein Rückfall ist.
 */
export function createFormat(locale: Locale, timeZone: string, showZone = false): Format {
  const zone: Intl.DateTimeFormatOptions = showZone ? { timeZoneName: "short" } : {};
  const dtf = (o: Intl.DateTimeFormatOptions, withZone = false) => new Intl.DateTimeFormat(locale, { ...o, timeZone, ...(withZone ? zone : {}) });
  return {
    // dateStyle/timeStyle lassen sich nicht mit timeZoneName kombinieren (TypeError); im Rückfall also einzelne Felder.
    dateTime: (at) =>
      (showZone
        ? dtf({ year: "2-digit", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }, true)
        : dtf({ dateStyle: "short", timeStyle: "short" })
      ).format(toDate(at)),
    date: (at) => dtf({ dateStyle: "short" }).format(toDate(at)),
    time: (at, withSeconds = true) => dtf({ hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) }, true).format(toDate(at)),
    number: (value, maximumFractionDigits = 1) => new Intl.NumberFormat(locale, { maximumFractionDigits }).format(value),
    duration(ms) {
      const total = Math.max(0, Math.round(ms / 1000));
      const parts: [number, "hour" | "minute" | "second"][] = [
        [Math.floor(total / 3600), "hour"],
        [Math.floor((total % 3600) / 60), "minute"],
        [total % 60, "second"],
      ];
      const shown = parts.filter(([v]) => v > 0);
      const list = shown.length > 0 ? shown : [[0, "second"] as [number, "second"]];
      return list.map(([value, unit]) => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short" }).format(value)).join(" ");
    },
    relative(at, now = new Date()) {
      const seconds = (toDate(at).getTime() - now.getTime()) / 1000;
      const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
      const abs = Math.abs(seconds);
      if (abs < 60) return rtf.format(Math.round(seconds), "second");
      if (abs < 3600) return rtf.format(Math.round(seconds / 60), "minute");
      if (abs < 86400) return rtf.format(Math.round(seconds / 3600), "hour");
      return rtf.format(Math.round(seconds / 86400), "day");
    },
  };
}
