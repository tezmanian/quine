"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/i18n/provider";
import { DEFAULT_CRITICS, DEFAULT_MAX_ROUNDS, parseCount, planningLimits } from "@/lib/plan-review";

/**
 * Berechneter Hinweis neben `planning.critics` und `planning.maxRounds` (Entscheidung 0029 C, Punkt 7): die Obergrenze der Läufe je
 * Aufgabe, aus den Werten, die gerade im Formular stehen. Ein leeres Feld zählt mit dem Standard bzw. dem angezeigten Ausgangswert.
 */
export function PlanningLimit({ critics, maxRounds }: { critics: string; maxRounds: string }) {
  const t = useT();
  const ref = useRef<HTMLParagraphElement>(null);
  const [values, setValues] = useState({ critics, maxRounds });
  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    const read = (): void => {
      const field = (name: string): string => {
        const el = form.elements.namedItem(name);
        return el instanceof HTMLInputElement ? el.value : "";
      };
      setValues({ critics: field("planning.critics"), maxRounds: field("planning.maxRounds") });
    };
    form.addEventListener("input", read);
    form.addEventListener("reset", read);
    return () => {
      form.removeEventListener("input", read);
      form.removeEventListener("reset", read);
    };
  }, []);
  const limits = planningLimits(parseCount(values.critics, DEFAULT_CRITICS), parseCount(values.maxRounds, DEFAULT_MAX_ROUNDS));
  return (
    <p ref={ref} className="rounded-md bg-muted p-2 text-xs" data-testid="planning-limit">
      {limits.critics === 0 ? t("settings.planningLimit.off") : t("settings.planningLimit.text", { runs: limits.reviewRuns, critics: limits.critics, rounds: parseCount(values.maxRounds, DEFAULT_MAX_ROUNDS), planRuns: limits.planRuns })}
    </p>
  );
}
