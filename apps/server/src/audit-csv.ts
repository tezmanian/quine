import type { AuditEntry } from "./audit-log.js";

/** Obergrenze der Zeilen eines Exports; mehr werden abgeschnitten (Kopfzeile `X-Audit-Truncated`). */
export const AUDIT_EXPORT_MAX_ROWS = 50_000;

export const AUDIT_CSV_HEADER: readonly string[] = ["Zeit", "Akteur-Art", "Akteur", "Aktion", "Projekt", "Ziel-Art", "Ziel", "Ergebnis", "Detail"];

/** UTF-8-Markierung, damit Excel die Datei als UTF-8 öffnet */
export const CSV_BOM = "﻿";

/**
 * Eine Zelle nach RFC 4180: Anführungszeichen, wenn Komma, Anführungszeichen oder Zeilenumbruch darin stehen (dann verdoppelt).
 * Schutz vor Formel-Injektion: Beginnt der Text mit `=`, `+`, `-`, `@`, Tab oder Wagenrücklauf, setzt eine Tabellenkalkulation ihn als Formel
 * um; deshalb steht ein `'` davor.
 */
export function csvCell(value: string | number | undefined): string {
  let text = value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const csvRow = (cells: readonly (string | number | undefined)[]): string => `${cells.map(csvCell).join(",")}\r\n`;

/** Die Zeile eines Eintrags in der Reihenfolge von `AUDIT_CSV_HEADER` */
export function auditRow(e: AuditEntry): string[] {
  return [e.at, e.actor.kind, e.actor.name === e.actor.id ? e.actor.id : `${e.actor.name} (${e.actor.id})`, e.action, e.projectId ?? "", e.target.type, e.target.id, e.status === undefined ? e.result : `${e.result} (${e.status})`, e.detail ?? ""];
}

/** Die ganze Datei: BOM, Kopfzeile, eine Zeile je Eintrag, Zeilenende CRLF. */
export function auditCsv(entries: readonly AuditEntry[]): string {
  return CSV_BOM + csvRow(AUDIT_CSV_HEADER) + entries.map((e) => csvRow(auditRow(e))).join("");
}
