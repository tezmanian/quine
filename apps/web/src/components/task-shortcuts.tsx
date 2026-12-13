"use client";

import { useRef } from "react";
import { useCan } from "@/components/current-user";
import { useRegisterPaletteAction, useRegisterShortcut, useShortcuts } from "@/components/shortcuts-provider";
import { useT } from "@/i18n/provider";
import { FINAL_STATUSES, phaseLabel } from "@/lib/status";

export interface TaskShortcutsProps {
  status: string;
  /** Es gibt einen offenen Plan mit Freigabeknopf (Status `awaiting-approval`, Plan ohne Entscheidung) */
  planOpen: boolean;
  /** Läufe der Aufgabe, ältester zuerst */
  runs: { id: string; phase: string }[];
}

const target = (name: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-palette-action="${name}"]`);

function reveal(el: HTMLElement) {
  if (!el.hasAttribute("tabindex") && !/^(a|button|input|textarea|select)$/i.test(el.tagName)) el.setAttribute("tabindex", "-1");
  el.scrollIntoView?.({ block: "center" });
  el.focus();
}

/**
 * Kürzel und Palettenaktionen der Aufgabenseite (muss unter `ProjectScope` stehen, die Rechte gelten im Projekt der Aufgabe).
 * Aktionen lösen die vorhandenen Knöpfe aus; so bleiben Server-Aktion, Rechteprüfung und Rückmeldung unverändert.
 * Verschwindet der Knopf (Statuswechsel), verschwindet auch der Eintrag. Rendert nichts.
 */
export function TaskShortcuts({ status, planOpen, runs }: TaskShortcutsProps) {
  const t = useT();
  const { announce } = useShortcuts();
  const cursor = useRef<{ key: string; index: number }>({ key: "", index: -1 });
  const key = runs.map((r) => r.id).join(",");
  if (cursor.current.key !== key) cursor.current = { key, index: runs.length - 1 };

  const mayDecide = useCan("decidePlan");
  const mayRequest = useCan("requestChanges");
  const mayStart = useCan("startTask");
  const mayRetry = useCan("retryTask");
  const mayCancel = useCan("cancelTask");

  useRegisterShortcut("log", () => {
    const section = document.getElementById("letzter-lauf");
    if (!section) return;
    reveal(section.querySelector<HTMLElement>('[data-testid="last-run"]') ?? section);
  });
  const go = (delta: -1 | 1) => {
    if (runs.length === 0) {
      announce(t("palette.runs.none"));
      return;
    }
    const next = cursor.current.index + delta;
    if (next < 0 || next >= runs.length) {
      announce(t(delta < 0 ? "palette.runs.first" : "palette.runs.last"));
      return;
    }
    cursor.current.index = next;
    const run = runs[next];
    const anchor = run && document.getElementById(`run-${run.id}`);
    if (anchor) reveal(anchor);
    if (run) announce(t("palette.runs.at", { number: next + 1, total: runs.length, phase: phaseLabel(run.phase, t) }));
  };
  useRegisterShortcut("prev-run", () => go(-1));
  useRegisterShortcut("next-run", () => go(1));

  const click = (name: string) => () => target(name)?.click();
  useRegisterPaletteAction({ id: "approve-plan", label: t("palette.actions.approvePlan"), run: click("approve-plan") }, mayDecide && planOpen);
  // Änderungen anfordern braucht einen Kommentar: die Aktion führt ins Feld, abgeschickt wird mit dem Knopf.
  useRegisterPaletteAction({ id: "request-changes", label: t("palette.actions.requestChanges"), run: () => {
    const field = target("request-changes");
    if (field) reveal(field);
  } }, mayRequest && status === "in-review");
  useRegisterPaletteAction({ id: "start-task", label: t("palette.actions.start"), run: click("start-task") }, mayStart && status === "approved");
  useRegisterPaletteAction({ id: "retry-task", label: status === "cancelled" ? t("palette.actions.reopen") : t("palette.actions.retry"), run: click("retry-task") }, mayRetry && (status === "failed" || status === "cancelled"));
  useRegisterPaletteAction({ id: "cancel-task", label: t("palette.actions.cancel"), confirm: t("palette.actions.cancelConfirm"), run: click("cancel-task") }, mayCancel && !FINAL_STATUSES.includes(status));
  return null;
}
