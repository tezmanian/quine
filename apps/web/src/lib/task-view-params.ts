/** Aufgabenseite: gewählter Lauf und Abschnitt in der URL (`?run=<id>&section=log|plan|review`), damit man den Stand teilen kann. */
export const TASK_SECTIONS = ["log", "plan", "review"] as const;
export type TaskSection = (typeof TASK_SECTIONS)[number];

/** Elemente-ID eines Abschnitts auf der Aufgabenseite (Sprungziel). */
export const sectionId = (section: TaskSection): string => `task-section-${section}`;

export interface TaskViewParams {
  run?: string;
  section?: TaskSection;
}

type Raw = Record<string, string | string[] | undefined> | URLSearchParams;

const first = (raw: Raw, key: string): string | undefined => {
  const v = raw instanceof URLSearchParams ? (raw.get(key) ?? undefined) : raw[key];
  const s = Array.isArray(v) ? v[0] : v;
  return s === undefined || s.trim() === "" ? undefined : s.trim();
};

/** Liest die Parameter; ein Lauf, der nicht zur Aufgabe gehört (`runIds`), und ein unbekannter Abschnitt werden verworfen. */
export function parseTaskView(raw: Raw, runIds: readonly string[]): TaskViewParams {
  const run = first(raw, "run");
  const section = first(raw, "section");
  return {
    ...(run !== undefined && runIds.includes(run) ? { run } : {}),
    ...(section !== undefined && (TASK_SECTIONS as readonly string[]).includes(section) ? { section: section as TaskSection } : {}),
  };
}

/** Adresse der Aufgabe mit Lauf und Abschnitt (fehlende entfallen). */
export function taskViewHref(taskId: string, view: TaskViewParams): string {
  const p = new URLSearchParams();
  if (view.run) p.set("run", view.run);
  if (view.section) p.set("section", view.section);
  const s = p.toString();
  return s === "" ? `/tasks/${taskId}` : `/tasks/${taskId}?${s}`;
}
