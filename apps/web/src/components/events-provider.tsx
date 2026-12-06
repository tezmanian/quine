"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FactoryEvent } from "@quine/plugin-sdk";

type Listener = (event: FactoryEvent) => void;

interface EventsContextValue {
  subscribe(listener: Listener): () => void;
  /** Steht die Verbindung zum Server gerade? */
  connected: boolean;
  /** Zählt bei jedem (Wieder-)Aufbau der Verbindung hoch: Wer Verlauf geladen hat, lädt dann neu. */
  generation: number;
}

const EventsContext = createContext<EventsContextValue>({ subscribe: () => () => undefined, connected: false, generation: 0 });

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

  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    let stopped = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const retry = (): void => {
      if (stopped) return;
      timer = setTimeout(() => void open(), Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)));
      attempt += 1;
    };

    async function open(): Promise<void> {
      try {
        const res = await fetch("/api/ticket", { method: "POST", cache: "no-store" });
        if (!res.ok) throw new Error(`Ticket: HTTP ${res.status}`);
        const { ticket, wsUrl } = (await res.json()) as { ticket: string; wsUrl: string };
        if (stopped) return;
        const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
        socket = ws;
        ws.onopen = () => {
          attempt = 0;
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
        ws.onclose = () => {
          setConnected(false);
          retry();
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
    };
  }, []);

  const value = useMemo(() => ({ subscribe, connected, generation }), [subscribe, connected, generation]);
  return <EventsContext.Provider value={value}>{children}</EventsContext.Provider>;
}
