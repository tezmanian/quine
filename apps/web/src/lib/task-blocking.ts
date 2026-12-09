import type { TaskView } from "./types";

/** Aufgaben, die auf diese warten: `dependsOn` enthält die Aufgabe und sie sind noch nicht erledigt (keine Selbstreferenz). */
export function blockedTasks(taskId: string, allTasks: readonly TaskView[]): { id: string; title: string; status: string }[] {
  return allTasks.filter((t) => t.id !== taskId && t.status !== "done" && t.dependsOn.includes(taskId)).map((t) => ({ id: t.id, title: t.title, status: t.status }));
}
