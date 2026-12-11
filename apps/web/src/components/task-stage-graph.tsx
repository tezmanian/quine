"use client";

import { useT } from "@/i18n/provider";
import type { StageChild, StageNode, StageState } from "@/lib/task-stages";

const STYLE: Record<StageState, { symbol: string; border: string; bg: string; text: string }> = {
  open: { symbol: "○", border: "#9AA3B2", bg: "#FFFFFF", text: "#5A6475" },
  running: { symbol: "●", border: "#1F6FEB", bg: "#E8F0FE", text: "#1E40AF" },
  ok: { symbol: "✓", border: "#1A7F37", bg: "#E6F4EA", text: "#166534" },
  failed: { symbol: "✗", border: "#CF222E", bg: "#FDE8EA", text: "#991B1B" },
  skipped: { symbol: "–", border: "#9AA3B2", bg: "#F1F2F4", text: "#6B7280" },
  "waiting-human": { symbol: "⏸", border: "#BF8700", bg: "#FFF4D6", text: "#92400E" },
};

function Name({ node }: { node: StageChild }) {
  const s = STYLE[node.state];
  const inner = (
    <>
      <span aria-hidden>{s.symbol} </span>
      {node.label}
    </>
  );
  return node.href ? (
    <a href={node.href} className="font-medium underline">
      {inner}
    </a>
  ) : (
    <span className="font-medium">{inner}</span>
  );
}

/** Stufen-Diagramm der Aufgabe: Kette als `<ol>` (bricht um), Zustand als Symbol, Text und Farbe; die aktuelle Stufe trägt `aria-current="step"`. */
export function TaskStageGraph({ stages }: { stages: StageNode[] }) {
  const t = useT();
  return (
    <ol className="flex flex-wrap gap-2" aria-label={t("ga.stages.aria")} data-testid="task-stage-graph">
      {stages.map((stage, i) => {
        const s = STYLE[stage.state];
        return (
          <li key={stage.key} aria-current={stage.current ? "step" : undefined} data-state={stage.state} data-stage={stage.key} className="min-w-28 rounded-md border-2 p-2 text-sm" style={{ borderColor: s.border, background: s.bg, borderStyle: stage.state === "open" ? "dashed" : "solid" }}>
            <div>
              <span aria-hidden className="text-xs text-muted-foreground">
                {i + 1}.{" "}
              </span>
              <Name node={stage} />
            </div>
            <p className="text-xs" style={{ color: s.text }}>
              {stage.text}
              {stage.loops && (
                <span data-testid="stage-loop" aria-label={t("ga.stages.loopAria", { n: stage.loops.count })}>
                  {" · "}
                  <span aria-hidden>↻ </span>
                  {stage.loops.text}
                </span>
              )}
            </p>
            {stage.children && (
              <ul className="mt-1 space-y-1 border-l-2 pl-2" style={{ borderColor: s.border }}>
                {stage.children.map((c) => (
                  <li key={c.key} data-state={c.state} className="text-xs">
                    <Name node={c} /> <span style={{ color: STYLE[c.state].text }}>{c.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ol>
  );
}
