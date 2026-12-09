"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { useQuineEvents } from "./events-provider";

/** Takt der Worker-Meldungen (Entscheidung 0019): so oft ändert sich die Belegung frühestens. */
export const SIDEBAR_REFRESH_MS = 60_000;

/**
 * Hält die Worker-Anzeige der Seitenleiste aktuell: Die Meldungen der Worker erzeugen keine Ereignisse, deshalb lädt sie die
 * Daten bei Aufgabenänderungen (entprellt) und alle 60 s neu. Kein Abruf je Sekunde; die Laufzeit zählt der Browser.
 */
export function SidebarRefresh() {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, SIDEBAR_REFRESH_MS);
    return () => {
      clearInterval(id);
      clearTimeout(timer.current);
    };
  }, [router]);

  useQuineEvents((event) => {
    if (event.type !== "task.status" && event.type !== "task.created") return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => router.refresh(), 1000);
  });

  return null;
}
