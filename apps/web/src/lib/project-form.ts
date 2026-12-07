/** Aus den Feldern der Projekt-Formulare den Body für die API des Servers bauen (rein, damit es ohne Browser testbar ist). */

const text = (form: FormData, key: string): string => {
  const v = form.get(key);
  return typeof v === "string" ? v.trim() : "";
};

/** Anlegen: `trackerPlugin` und `intakeLabel` nur, wenn angegeben (sonst gelten die Standards des Servers: kein Ticketsystem, Label `quine`). */
export function createProjectBody(form: FormData): Record<string, unknown> {
  return {
    name: text(form, "name"),
    repoUrl: text(form, "repoUrl"),
    scmPlugin: text(form, "scmPlugin"),
    automation: text(form, "automation") || "suggest",
    maxParallelRuns: Number(text(form, "maxParallelRuns") || 2),
    ...(text(form, "trackerPlugin") ? { trackerPlugin: text(form, "trackerPlugin") } : {}),
    ...(text(form, "intakeLabel") ? { intakeLabel: text(form, "intakeLabel") } : {}),
  };
}

/** Ändern: leere Auswahl „Ticketsystem“ entfernt das Ticketsystem (`null`). */
export function updateProjectBody(form: FormData): Record<string, unknown> {
  return {
    name: text(form, "name"),
    automation: text(form, "automation"),
    maxParallelRuns: Number(text(form, "maxParallelRuns")),
    intakeLabel: text(form, "intakeLabel"),
    trackerPlugin: text(form, "trackerPlugin") || null,
  };
}
