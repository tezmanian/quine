import type { FactoryEvent } from "@quine/plugin-sdk";

/** Alles, was über `/events` an die UI geht: die `FactoryEvent`s, auch `server.error`. */
export type UiMessage = FactoryEvent;

export interface UiClient {
  send(message: string): void;
}

/** Verteilt Nachrichten an alle verbundenen UI-Clients (WebSocket `/events`). */
export class EventHub {
  private readonly clients = new Set<UiClient>();

  add(client: UiClient): () => void {
    this.clients.add(client);
    return () => {
      this.clients.delete(client);
    };
  }

  get size(): number {
    return this.clients.size;
  }

  broadcast(message: UiMessage): void {
    const text = JSON.stringify(message);
    for (const client of [...this.clients]) {
      try {
        client.send(text);
      } catch {
        // Kaputte Verbindung: entfernen, die anderen bekommen die Nachricht trotzdem.
        this.clients.delete(client);
      }
    }
  }
}
