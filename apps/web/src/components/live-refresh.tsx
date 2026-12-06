"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { useQuineEvents } from "./events-provider";

/** Lädt die Seite neu (nur die Daten), wenn sich Aufgaben ändern. `taskId` begrenzt das auf eine Aufgabe. */
export function LiveRefresh({ taskId }: { taskId?: string }) {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  useQuineEvents((event) => {
    const relevant =
      (event.type === "task.status" && (taskId === undefined || event.taskId === taskId)) ||
      (event.type === "task.created" && taskId === undefined) ||
      (event.type === "plan.ready" && (taskId === undefined || event.plan.taskId === taskId));
    if (!relevant) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => router.refresh(), 250);
  });

  return null;
}
