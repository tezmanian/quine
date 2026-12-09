"use client";

import { useEffect, useState } from "react";

/**
 * Aktuelle Uhrzeit des Browsers, alle 30 s erneuert (nur solange `active`). Vor dem Mount `undefined`, damit Server und
 * Browser dasselbe rendern (keine Hydration-Abweichung); der Aufrufer zeigt dann keine Laufzeit.
 */
export function useNow(active = true, intervalMs = 30_000): Date | undefined {
  const [now, setNow] = useState<Date | undefined>(undefined);
  useEffect(() => {
    if (!active) return undefined;
    setNow(new Date());
    const id = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return now;
}
