"use client";

import { useState } from "react";
import { Textarea } from "@/components/ui/input";
import { useT } from "@/i18n/provider";
import { joinSelection, splitSelection } from "@/lib/worker-assignment";

/**
 * Eingabe für `workers.allowed`: Kontrollkästchen für die bekannten (gemeldeten) Worker und ein Textfeld für weitere Kennungen
 * (Worker, die sich noch nicht gemeldet haben). Das Formular bekommt wie bei den anderen Zeilenlisten einen Text in `name`.
 */
export function WorkerPicker({ id, name, defaultValue, known }: { id: string; name: string; defaultValue: string; known: string[] }) {
  const t = useT();
  const initial = splitSelection(defaultValue, known);
  const [selected, setSelected] = useState<string[]>(initial.choices.filter((c) => c.checked).map((c) => c.id));
  const [extra, setExtra] = useState(initial.extra);
  const toggle = (workerId: string, on: boolean): void => setSelected((s) => (on ? [...s, workerId] : s.filter((x) => x !== workerId)));
  return (
    <div className="w-full space-y-3" data-testid={`worker-picker-${name}`}>
      <input type="hidden" name={name} value={joinSelection(selected, extra)} data-testid="worker-picker-value" />
      <fieldset className="space-y-1" aria-describedby={`${id}-origin`}>
        <legend className="text-xs font-medium">{t("workerAssignment.picker.known")}</legend>
        {initial.choices.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("workerAssignment.picker.none")}</p>
        ) : (
          initial.choices.map((c) => (
            <label key={c.id} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={selected.includes(c.id)} onChange={(e) => toggle(c.id, e.target.checked)} data-testid={`worker-choice-${c.id}`} />
              <span className="font-mono">{c.id}</span>
            </label>
          ))
        )}
      </fieldset>
      <div className="space-y-1">
        <label htmlFor={`${id}-extra`} className="text-xs font-medium">
          {t("workerAssignment.picker.extra")}
        </label>
        <Textarea id={`${id}-extra`} rows={3} value={extra} onChange={(e) => setExtra(e.target.value)} className="font-mono text-xs" data-testid="worker-picker-extra" />
        <p className="text-xs text-muted-foreground">{t("workerAssignment.picker.extraHelp")}</p>
      </div>
      <p className="text-xs text-muted-foreground">{t("workerAssignment.picker.allHint")}</p>
    </div>
  );
}
