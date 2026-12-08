import type { SettingRow } from "@/components/settings-form";
import { describeOrigin, describeProjectOrigin, fieldFromDef, inputValue, timeoutWarning } from "./settings-form";
import type { ProjectSettingEntry, SettingsView } from "./types";

/** Zeilen der globalen Seite für die Einträge eines Abschnitts (rein, damit es ohne Browser testbar ist). */
export function globalRows(view: SettingsView, sectionId: string): SettingRow[] {
  const warning = timeoutWarning(view);
  return view.registry
    .filter((def) => def.section === sectionId && def.scope !== "project")
    .map((def) => {
      const field = fieldFromDef(def);
      const origin = describeOrigin(field, view);
      const ui = view.global[def.key]?.ui ?? null;
      return {
        ...field,
        value: ui === null ? "" : inputValue(field, ui),
        isSet: ui !== null,
        origin: origin.text,
        originKind: origin.kind,
        warning: def.key === "agent.timeoutMs" ? warning : undefined,
      };
    });
}

/** Zeilen der Projektseite für die Einträge eines Abschnitts. */
export function projectRows(entries: ProjectSettingEntry[], sectionId: string): SettingRow[] {
  return entries
    .filter((entry) => entry.section === sectionId)
    .map((entry) => {
      const field = fieldFromDef(entry);
      const origin = describeProjectOrigin(field, entry);
      return {
        ...field,
        value: entry.own === null ? "" : inputValue(field, entry.own),
        isSet: entry.own !== null,
        origin: origin.text,
        originKind: origin.kind,
        warning: undefined,
      };
    });
}
