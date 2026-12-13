import type { QualityCheck } from "./types";

/** Farbe der Ampel: `red` nur, wenn die Stufe den Merge blockiert; rot bei `info`/`warn` ist gelb; übersprungen ist grau */
export type Light = "green" | "yellow" | "red" | "grey";

export const CHECK_IDS = ["coverage", "lint", "bundle", "audit", "docs"] as const;

export function lightOf(check: Pick<QualityCheck, "status" | "level">): Light {
  if (check.status === "green") return "green";
  if (check.status === "red") return check.level === "block" ? "red" : "yellow";
  return "grey";
}

/** Anzeige-Wert je Prüfung: Abdeckung in Prozent, Bundle in KB/MB, sonst eine Zahl */
export function formatValue(id: string, value: number | undefined, locale: string): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const nf = (n: number, digits = 1): string => new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(n);
  if (id === "coverage") return `${nf(value, 2)} %`;
  if (id === "bundle") {
    if (value >= 1024 * 1024) return `${nf(value / (1024 * 1024))} MB`;
    if (value >= 1024) return `${nf(value / 1024)} KB`;
    return `${nf(value, 0)} B`;
  }
  return nf(value, 0);
}

/** „alt → neu“; ohne alten Wert nur der neue, ohne beide `undefined` */
export function changeText(check: QualityCheck, locale: string): string | undefined {
  const now = formatValue(check.id, check.value, locale);
  const old = formatValue(check.id, check.previous, locale);
  if (now === undefined) return undefined;
  return old === undefined ? now : `${old} → ${now}`;
}

/** Bekannte Prüfungen zuerst in fester Reihenfolge; unbekannte (neuer Server) folgen */
export function sortChecks<T extends { id: string }>(checks: readonly T[]): T[] {
  const rank = (id: string): number => {
    const i = (CHECK_IDS as readonly string[]).indexOf(id);
    return i < 0 ? CHECK_IDS.length : i;
  };
  return [...checks].sort((a, b) => rank(a.id) - rank(b.id));
}

/** Punkte der Linie (SVG `points`) für den Verlauf: x nach Tag (30 Tage), y nach Gesundheitswert 0–100 (oben = 100) */
export function sparkPoints(days: readonly { date: string; health: number }[], width: number, height: number, now: Date = new Date()): string {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const span = 29 * 86_400_000;
  return days
    .map((d) => {
      const t = Date.parse(`${d.date}T00:00:00Z`);
      const x = Math.min(1, Math.max(0, (t - (end - span)) / span)) * width;
      const y = height - (Math.min(100, Math.max(0, d.health)) / 100) * height;
      return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
    })
    .join(" ");
}
