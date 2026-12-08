import type { RunReview, ReviewFinding } from "./types";

/** Befunde des Review-Agenten für die Anzeige: wichtige zuerst, sonst in der Reihenfolge des Agenten. */
export function sortFindings(findings: readonly ReviewFinding[]): ReviewFinding[] {
  return [...findings].sort((a, b) => Number(b.severity === "important") - Number(a.severity === "important"));
}

export const SEVERITY_LABELS: Record<ReviewFinding["severity"], string> = { important: "wichtig", minor: "gering" };

/** Ort eines Befunds: `Datei:Zeile`, nur `Datei` oder leer. */
export function findingPlace(finding: Pick<ReviewFinding, "file" | "line">): string {
  if (finding.file === "") return "";
  return finding.line === undefined || finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
}

/** Eine Zeile über dem Ergebnis: Hinweis des Workers oder die Zahl der Befunde. */
export function reviewHeadline(review: Pick<RunReview, "findings" | "notice">): string {
  if (review.notice) return review.notice;
  const important = review.findings.filter((f) => f.severity === "important").length;
  if (review.findings.length === 0) return "Keine Befunde.";
  return `${review.findings.length} ${review.findings.length === 1 ? "Befund" : "Befunde"}, davon ${important} wichtig.`;
}
