import type { TFunction } from "@/i18n/translate";
import type { RunReview, ReviewFinding } from "./types";

/** Befunde des Review-Agenten für die Anzeige: wichtige zuerst, sonst in der Reihenfolge des Agenten. */
export function sortFindings(findings: readonly ReviewFinding[]): ReviewFinding[] {
  return [...findings].sort((a, b) => Number(b.severity === "important") - Number(a.severity === "important"));
}

export const severityLabel = (severity: ReviewFinding["severity"], t: TFunction): string => t(`review.severity.${severity}`);

/** Beschriftung der Einordnung (`scope`); `undefined` ohne Einordnung. */
export const scopeLabel = (scope: ReviewFinding["scope"], t: TFunction): string | undefined => (scope === undefined ? undefined : t(`review.scope.${scope}`));

/** Ort eines Befunds: `Datei:Zeile`, nur `Datei` oder leer. */
export function findingPlace(finding: Pick<ReviewFinding, "file" | "line">): string {
  if (finding.file === "") return "";
  return finding.line === undefined || finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
}

/** Eine Zeile über dem Ergebnis: Hinweis des Workers oder die Zahl der Befunde. */
export function reviewHeadline(t: TFunction, review: Pick<RunReview, "findings" | "notice">): string {
  if (review.notice) return review.notice;
  const important = review.findings.filter((f) => f.severity === "important").length;
  if (review.findings.length === 0) return t("review.noFindings");
  return t("review.findings", { count: review.findings.length, important });
}
