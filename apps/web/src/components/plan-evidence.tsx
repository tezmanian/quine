import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { useT } from "@/i18n/provider";
import { evidenceAnchor, hasFile, resolveShort, splitMarkers, stateOf } from "@/lib/plan-evidence";
import type { EvidenceView } from "@/lib/types";

/** Zitierte Nachweise je ID (`null`: unbekannt, fehlt oder anderes Projekt) */
export type PlanEvidenceMap = Record<string, EvidenceView | null>;

/**
 * Text mit Markern `[E:<kurz-id>]`: der Marker wird zum Link auf den Nachweis unter dem Plan (Anker), nicht auflösbare bleiben Text.
 * Alles ist React-Text, kein HTML: Fremdtext des Planers kann nichts einschleusen.
 */
export function WithMarkers({ text, ids, scope }: { text: string; ids: readonly string[]; scope: string }): ReactNode {
  return splitMarkers(text).map((segment, i) => {
    if (segment.kind === "text") return segment.text;
    const id = resolveShort(segment.short, ids);
    return id === undefined ? (
      segment.text
    ) : (
      <a key={i} href={`#${evidenceAnchor(scope, id)}`} className="rounded bg-muted px-1 font-mono text-xs text-primary underline" data-testid="evidence-marker">
        {segment.text}
      </a>
    );
  });
}

/** Liste der Nachweise, die der Plan zitiert: Behauptung, Art, Konfidenz, Grenzen; „gelöscht“ und „unbekannt“ bleiben sichtbar. */
export function PlanEvidence({ ids, evidence, scope }: { ids: readonly string[]; evidence: PlanEvidenceMap; scope: string }) {
  const t = useT();
  if (ids.length === 0) return null;
  return (
    <div className="min-w-0" data-testid="plan-evidence">
      <h4 className="text-xs font-medium text-muted-foreground">{t("ga.plan.evidence.title")}</h4>
      <ul className="space-y-2 text-sm">
        {ids.map((id) => {
          const view = evidence[id];
          const state = stateOf(view);
          return (
            <li key={id} id={evidenceAnchor(scope, id)} className="min-w-0 break-words rounded border p-2" data-testid="plan-evidence-item" data-state={state}>
              <div className="flex flex-wrap items-center gap-2">
                <code className="text-xs">{id.slice(0, 8)}</code>
                {state === "present" && view && (
                  <>
                    <Badge variant="outline">{t(`ga.plan.evidence.kind.${view.kind}`)}</Badge>
                    <span className="text-xs text-muted-foreground">{t("ga.plan.evidence.confidence", { percent: Math.round(Math.min(Math.max(view.confidence, 0), 1) * 100) })}</span>
                    {hasFile(view) && (
                      <a href={`/api/evidence/${encodeURIComponent(view.id)}/file`} className="text-xs underline" data-testid="evidence-download">
                        {t("ga.plan.evidence.download")}
                      </a>
                    )}
                  </>
                )}
                {state === "deleted" && <Badge variant="destructive">{t("ga.plan.evidence.deleted")}</Badge>}
                {state === "unknown" && <Badge variant="destructive">{t("ga.plan.evidence.unknown")}</Badge>}
              </div>
              {state === "present" && view && (
                <>
                  <p>{view.claim}</p>
                  {view.limits !== "" && <p className="text-xs text-muted-foreground">{t("ga.plan.evidence.limits", { limits: view.limits })}</p>}
                </>
              )}
              {state === "deleted" && <p className="text-xs text-muted-foreground">{t("ga.plan.evidence.deletedHint")}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
