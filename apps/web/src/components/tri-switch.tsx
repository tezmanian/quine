"use client";

import { useState } from "react";
import { useT } from "@/i18n/provider";
import { BOOL_STATE_KEYS, ariaCheckedOf, hiddenBoolValue, nextBoolState, toBoolState } from "@/lib/settings-form";
import { Button } from "@/components/ui/button";

/**
 * Dreizustands-Schalter für `bool`-Einstellungen: nicht gesetzt (Standard) → an → aus. Das versteckte Feld trägt den Zustand
 * (`""`, `"true"`, `"false"`) ins FormData, die Server-Aktion bleibt unverändert. Leertaste/Enter schalten (nativer Button).
 */
export function TriSwitch({ id, name, label, defaultValue, describedBy }: { id: string; name: string; label: string; defaultValue: string; describedBy: string }) {
  const t = useT();
  const [state, setState] = useState(toBoolState(defaultValue));
  const on = state === "true";
  return (
    <div className="flex items-center gap-2">
      <input type="hidden" name={name} value={hiddenBoolValue(state)} />
      <button
        type="button"
        id={id}
        role="switch"
        aria-checked={ariaCheckedOf(state)}
        aria-label={label}
        aria-describedby={describedBy}
        onClick={() => setState(nextBoolState(state))}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 ${on ? "bg-primary" : "bg-muted"} ${state === "" ? "opacity-60" : ""}`}
      >
        <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${on ? "translate-x-6" : state === "" ? "translate-x-3" : "translate-x-1"}`} />
      </button>
      <span className="text-sm" data-testid={`${id}-state`}>
        {t(BOOL_STATE_KEYS[state])}
      </span>
      {state !== "" && (
        <Button type="button" variant="ghost" size="sm" onClick={() => setState("")}>
          {t("settings.state.default")}
        </Button>
      )}
    </div>
  );
}
