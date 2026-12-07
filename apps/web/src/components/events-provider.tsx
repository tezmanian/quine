"use client";

import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FactoryEvent } from "@quine/plugin-sdk";
import { afterClose, backoffMs, shouldStopOnTicketStatus } from "@/lib/events-retry";

type Listener = (event: FactoryEvent) => void;

interface EventsContextValue {
  subscribe(listener: Listener): () => void;
  /** Steht die Verbindung zum Server gerade? */
  connected: boolean;
  /** Zählt bei jedem (Wieder-)Aufbau der Verbindung hoch: Wer Verlauf geladen hat, lädt dann neu. */
  generation: number;
  /** Schließt die Verbindung und verbindet nicht wieder (vor dem Abmelden); erst nach dem Verlassen von `/login` geht es weiter. */
  disconnect(): void;
}

const EventsContext = createContext<EventsContextValue>({ subscribe: () => () => undefined, connected: false, generation: 0, disconnect: () => undefined });

export const useEvents = (): EventsContextValue => useContext(EventsContext);

/** Ruft `listener` für jedes Ereignis des Servers auf (ein WebSocket für die ganze Seite). */
export function useQuineEvents(listener: Listener): void {
  const { subscribe } = useEvents();
  const ref = useRef(listener);
  ref.current = listener;
  useEffect(() => subscribe((event) => ref.current(event)), [subscribe]);
}

/**
 * Hält die Live-Verbindung zum Server: holt über den Next.js-Server ein einmaliges Ticket und verbindet sich damit
 * direkt per WebSocket (Entscheidung 0013, Punkt 1). Bricht sie ab, wird mit wachsendem Abstand neu verbunden.
 */
export function EventsProvider({ children }: { children: ReactNode }) {
  const listeners = useRef(new Set<Listener>());
  const [connected, setConnected] = useState(false);
  const [generation, setGeneration] = useState(0);
  // Auf `/login` gibt es keine Sitzung: keine Verbindung. Wer sich anmeldet und die Seite verlässt, verbindet neu.
  const pathname = usePathname();
  const onLogin = pathname === "/login";
  const stopCurrent = useRef<() => void>(() => undefined);
  const disconnect = useCallback(() => stopCurrent.current(), []);

  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (onLogin) {
      setConnected(false);
      return undefined;
    }
    let stopped = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let openedAt = 0;

    // `stopped` gilt vor jedem Schritt: Ein laufender Wiederholungs-Timer oder eine offene Ticket-Anfrage öffnet nach dem
    // Abmelden nichts mehr.
    stopCurrent.current = () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      socket?.close();
      setConnected(false);
    };
    const retry = (delayMs: number = backoffMs(attempt)): void => {
      if (stopped) return;
      timer = setTimeout(() => void open(), delayMs);
      attempt += 1;
    };

    async function open(): Promise<void> {
      try {
        const res = await fetch("/api/ticket", { method: "POST", cache: "no-store" });
        // Ohne gültige Sitzung (401) hilft Wiederholen nicht.
        if (shouldStopOnTicketStatus(res.status)) {
          stopped = true;
          setConnected(false);
          return;
        }
        if (!res.ok) throw new Error(`Ticket: HTTP ${res.status}`);
        const { ticket, wsUrl } = (await res.json()) as { ticket: string; wsUrl: string };
        if (stopped) return;
        const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
        socket = ws;
        ws.onopen = () => {
          openedAt = Date.now();
          setConnected(true);
          setGeneration((g) => g + 1);
        };
        ws.onmessage = (message) => {
          let event: FactoryEvent;
          try {
            event = JSON.parse(String(message.data)) as FactoryEvent;
          } catch {
            return;
          }
          for (const listener of [...listeners.current]) listener(event);
        };
        // Schließt der Server wegen des Sitzungsendes (4401), holt die UI ein neues Ticket: Ist die Sitzung wirklich weg,
        // antwortet die Ticket-Route mit 401 und die Wiederholung endet; sonst geht es mit kurzer, nie leerer Wartezeit weiter.
        ws.onclose = (event) => {
          setConnected(false);
          const next = afterClose({ code: event.code, attempt, livedMs: openedAt === 0 ? 0 : Date.now() - openedAt });
          openedAt = 0;
          attempt = next.attempt - 1;
          retry(next.delayMs);
        };
        ws.onerror = () => ws.close();
      } catch {
        setConnected(false);
        retry();
      }
    }

    void open();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      socket?.close();
      stopCurrent.current = () => undefined;
    };
  }, [onLogin]);

  const value = useMemo(() => ({ subscribe, connected, generation, disconnect }), [subscribe, connected, generation, disconnect]);
  return <EventsContext.Provider value={value}>{children}</EventsContext.Provider>;
}
