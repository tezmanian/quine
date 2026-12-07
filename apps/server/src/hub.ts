import type { FactoryEvent } from "@quine/plugin-sdk";

/** Alles, was über `/events` an die UI geht: die `FactoryEvent`s, auch `server.error`. */
export type UiMessage = FactoryEvent;

/** Close-Code, wenn der Server die Verbindung beendet, weil die Sitzung endet (abgemeldet, gesperrt, abgelaufen). */
export const SESSION_ENDED_CODE = 4401;
export const SESSION_ENDED_REASON = "Sitzung beendet";

export interface UiClient {
  send(message: string): void;
  /** Sitzung, an die die Verbindung gebunden ist (nur mit auth-Plugin und Sitzungs-Ticket) */
  sessionId?: string;
  userId?: string;
  close?(code: number, reason: string): void;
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

  /** Schließt alle Verbindungen der Sitzung. */
  closeSession(sessionId: string): void {
    this.closeWhere((c) => c.sessionId === sessionId);
  }

  /** Schließt alle Verbindungen des Benutzers (Sperre). */
  closeUser(userId: string): void {
    this.closeWhere((c) => c.userId === userId);
  }

  /** Schließt die Verbindungen aller gebundenen Sitzungen, die `isValid` verneint (Ablauf). Fehler der Prüfung schließen nichts. */
  async sweep(isValid: (sessionId: string) => Promise<boolean>): Promise<void> {
    const ids = new Set<string>();
    for (const c of this.clients) if (c.sessionId !== undefined) ids.add(c.sessionId);
    for (const id of ids) {
      let valid = true;
      try {
        valid = await isValid(id);
      } catch {
        continue;
      }
      if (!valid) this.closeSession(id);
    }
  }

  private closeWhere(match: (client: UiClient) => boolean): void {
    for (const client of [...this.clients]) {
      if (!match(client)) continue;
      this.clients.delete(client);
      try {
        client.close?.(SESSION_ENDED_CODE, SESSION_ENDED_REASON);
      } catch {
        // schon geschlossen
      }
    }
  }
}
