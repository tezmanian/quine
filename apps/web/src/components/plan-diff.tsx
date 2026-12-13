"use client";

import { useT } from "@/i18n/provider";
import { diffPlans, type PlanContent, type SectionDiff } from "@/lib/plan-diff";

const MARK = { same: " ", added: "+", removed: "−" } as const;
const CLASS = { same: "", added: "bg-green-50 text-green-900", removed: "bg-red-50 text-red-900 line-through" } as const;

/** Diff eines Abschnitts; Text immer als reiner Text, Art der Änderung zusätzlich als verstecktes Wort (nicht nur Farbe). */
export function SectionDiffView({ diff }: { diff: SectionDiff }) {
  const t = useT();
  const title = t(`ga.plan.compareSection.${diff.section}`);
  return (
    <div className="min-w-0" data-testid="plan-diff-section" data-section={diff.section} data-changed={diff.changed}>
      <h5 className="text-xs font-medium text-muted-foreground">
        {title} · {diff.changed ? <span data-testid="plan-diff-counts">{t("ga.plan.compareCounts", { added: diff.added, removed: diff.removed })}</span> : <span>{t("ga.plan.compareUnchanged")}</span>}
      </h5>
      {diff.changed && (
        <ul className="font-mono text-xs">
          {diff.lines.map((l, i) => (
            <li key={i} className={`whitespace-pre-wrap break-words px-1 ${CLASS[l.kind]}`} data-testid="plan-diff-line" data-kind={l.kind}>
              <span aria-hidden="true">{MARK[l.kind]} </span>
              <span className="sr-only">{t(`ga.plan.compareKind.${l.kind}`)}: </span>
              {l.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Alle Abschnitte des Unterschieds `before` → `after` */
export function PlanDiffView({ before, after }: { before: PlanContent; after: PlanContent }) {
  const t = useT();
  const diffs = diffPlans(before, after);
  const changed = diffs.some((d) => d.changed);
  return (
    <div className="space-y-2" data-testid="plan-diff">
      {!changed && <p className="text-xs text-muted-foreground">{t("ga.plan.compareNone")}</p>}
      {diffs.map((d) => (
        <SectionDiffView key={d.section} diff={d} />
      ))}
    </div>
  );
}

/** Eingeklappter Vergleich mit dem Vorgängerplan; ohne Vorgänger nichts. */
export function PlanCompare({ previous, previousNumber, current }: { previous?: PlanContent | undefined; previousNumber: number; current: PlanContent }) {
  const t = useT();
  if (!previous) return null;
  return (
    <details data-testid="plan-compare">
      <summary className="cursor-pointer text-xs text-muted-foreground">{t("ga.plan.compare", { number: previousNumber })}</summary>
      <div className="mt-2">
        <PlanDiffView before={previous} after={current} />
      </div>
    </details>
  );
}
