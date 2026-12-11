"use client";

import { useI18n } from "@/i18n/provider";
import { historyLine } from "@/lib/agents";
import type { AgentHistoryEntry } from "@/lib/types";

/**
 * Aufklappbarer Änderungsverlauf eines Agenten (Entscheidung 0036): wer, wann, Feld, alt → neu (Texte gekürzt).
 * `entries === null`: der Verlauf ließ sich nicht laden; das Formular bleibt benutzbar.
 */
export function AgentHistory({ entries }: { entries: AgentHistoryEntry[] | null }) {
  const ctx = useI18n();
  const { t } = ctx;
  return (
    <details className="rounded-md border p-3 text-sm" data-testid="agent-history">
      <summary className="cursor-pointer font-semibold">{t("agents.history.title")}</summary>
      {entries === null ? (
        <p role="alert" className="pt-2 text-xs text-red-700" data-testid="agent-history-error">
          {t("agents.history.loadError")}
        </p>
      ) : entries.length === 0 ? (
        <p className="pt-2 text-xs text-muted-foreground" data-testid="agent-history-empty">
          {t("agents.history.none")}
        </p>
      ) : (
        <ul className="list-disc space-y-1 pl-4 pt-2 text-xs text-muted-foreground" data-testid="agent-history-list">
          {entries.map((e, i) => (
            <li key={`${e.at}-${e.field ?? ""}-${i}`} className="break-words">
              {historyLine(e, ctx)}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
