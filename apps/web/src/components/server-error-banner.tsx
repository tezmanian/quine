"use client";

import { usePathname } from "next/navigation";
import { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useEvents, useQuineEvents } from "./events-provider";

interface Notice {
  id: number;
  message: string;
  source?: string;
}

/** Fehler des Servers (`server.error`) als Hinweis in der Oberfläche; dazu ein Hinweis, wenn die Live-Verbindung fehlt. */
export function ServerErrorBanner() {
  const [notices, setNotices] = useState<Notice[]>([]);
  const { connected } = useEvents();
  const onLogin = usePathname() === "/login"; // dort gibt es keine Verbindung (keine Sitzung)

  useQuineEvents((event) => {
    if (event.type !== "server.error") return;
    setNotices((list) => [...list.slice(-2), { id: Date.now() + Math.random(), message: event.message, ...(event.source ? { source: event.source } : {}) }]);
  });

  return (
    <div className="space-y-2" data-testid="server-notices">
      {!connected && !onLogin && (
        <p className="text-xs text-muted-foreground" data-testid="live-status">
          Live-Verbindung zum Server fehlt oder wird aufgebaut. Die Seite aktualisiert sich dann nicht von selbst.
        </p>
      )}
      {notices.map((n) => (
        <Alert key={n.id} variant="destructive" className="flex items-start justify-between gap-4">
          <span>
            <strong>Fehler im Server{n.source ? ` (${n.source})` : ""}:</strong> {n.message}
          </span>
          <Button variant="ghost" size="sm" onClick={() => setNotices((list) => list.filter((x) => x.id !== n.id))}>
            Schließen
          </Button>
        </Alert>
      ))}
    </div>
  );
}
