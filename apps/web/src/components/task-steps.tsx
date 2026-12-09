"use client";

import { useT } from "@/i18n/provider";
import type { Step, StepState } from "@/lib/task-steps";

const STYLE: Record<StepState, { dot: string; text: string }> = {
  done: { dot: "#16A34A", text: "#166534" },
  current: { dot: "#D97706", text: "#92400E" },
  todo: { dot: "#A1A1AA", text: "#52525B" },
  failed: { dot: "#B91C1C", text: "#991B1B" },
};

/** Schrittleiste der Aufgabe: Zustand als Farbe und als Text; die aktuelle Stufe trägt `aria-current="step"`. */
export function TaskSteps({ steps }: { steps: Step[] }) {
  const t = useT();
  return (
    <ol className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" aria-label={t("ga.steps.aria")} data-testid="task-steps">
      {steps.map((step, i) => {
        const s = STYLE[step.state];
        return (
          <li key={step.key} aria-current={step.state === "current" ? "step" : undefined} data-state={step.state} className="rounded-md border p-2" style={{ borderColor: s.dot }}>
            <div className="flex items-center gap-2 text-sm font-medium">
              <span aria-hidden className="inline-block size-2.5 rounded-full" style={{ background: s.dot }} />
              <span>
                {i + 1}. {step.label}
              </span>
            </div>
            <p className="mt-0.5 text-xs" style={{ color: s.text }}>
              {step.text}
            </p>
          </li>
        );
      })}
    </ol>
  );
}
