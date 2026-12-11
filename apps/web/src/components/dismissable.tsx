"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

/**
 * Blendet seinen Inhalt aus, wenn der Benutzer ihn für diesen Schlüssel geschlossen hat (`localStorage`). Beim ersten Rendern ist der
 * Inhalt sichtbar (kein Unterschied zwischen Server und Browser); ein früheres Schließen greift nach dem Laden. Ändert sich der
 * Schlüssel (z. B. neuer Stand von main), erscheint der Hinweis wieder.
 */
export function Dismissable({ storageKey, label, children }: { storageKey: string; label: string; children: ReactNode }) {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    try {
      setHidden(window.localStorage.getItem(storageKey) === "1");
    } catch {
      setHidden(false); // Speicher gesperrt: der Hinweis bleibt sichtbar
    }
  }, [storageKey]);
  if (hidden) return null;
  return (
    <div className="flex items-start justify-between gap-4" data-testid="dismissable">
      <div className="min-w-0 flex-1">{children}</div>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          try {
            window.localStorage.setItem(storageKey, "1");
          } catch {
            // nur für diese Ansicht ausblenden
          }
          setHidden(true);
        }}
      >
        {label}
      </Button>
    </div>
  );
}
