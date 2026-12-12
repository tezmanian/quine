import type { FactoryEvent } from "@quine/plugin-sdk";

/** Die Pause (`SystemPauseStore`) hat sich geändert: offene Seiten laden das Banner neu. Geht an jeden Client, nie gefiltert. */
export interface SystemPauseMessage {
  type: "system.pause";
  paused: boolean;
}

/** Alles, was über `/events` an die UI geht: die `FactoryEvent`s (auch `server.error`) und `system.pause`. */
export type UiMessage = FactoryEvent | SystemPauseMessage;

/** Close-Code, wenn der Server die Verbindung beendet, weil die Sitzung endet (abgemeldet, gesperrt, abgelaufen). */
export const SESSION_ENDED_CODE = 4401;
export const SESSION_ENDED_REASON = "Sitzung beendet";

export interface UiClient {
  send(message: string): void;
  /** Sitzung, an die die Verbindung gebunden ist (nur mit auth-Plugin und Sitzungs-Ticket) */
  sessionId?: string;
  userId?: string;
  /**
   * Darf der Client Nachrichten dieses Projekts sehen (Entscheidung 0038: Sichtbarkeit)? Fehlt die Funktion, bekommt er alles
   * (kein auth-Plugin, oder Verbindung nur mit UI-Token). `undefined` = Nachricht ohne Projekt (z. B. `server.error`).
   * Wird bei jeder Nachricht neu gefragt: Eine Rollenänderung bei offener Verbindung gilt spätestens beim nächsten Ereignis.
   */
  canSee?: (projectId: string | undefined) => Promise<boolean>;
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

  private projectOf: ((message: UiMessage) => Promise<string | undefined>) | undefined;
  /** Filter-Aufträge laufen nacheinander, damit die Reihenfolge der Nachrichten je Client bleibt */
  private filterChain: Promise<void> = Promise.resolve();

  /** Setzt, wie das Projekt einer Nachricht bestimmt wird (für Clients mit `canSee`). */
  setProjectResolver(resolve: (message: UiMessage) => Promise<string | undefined>): void {
    this.projectOf = resolve;
  }

  broadcast(message: UiMessage): void {
    const text = JSON.stringify(message);
    const filtered: UiClient[] = [];
    for (const client of [...this.clients]) {
      if (client.canSee && message.type !== "system.pause") filtered.push(client);
      else this.deliver(client, text);
    }
    if (filtered.length === 0) return;
    this.filterChain = this.filterChain.then(async () => {
      let projectId: string | undefined;
      try {
        projectId = await this.projectOf?.(message);
      } catch {
        projectId = undefined; // unbekannt: nur Clients, die Nachrichten ohne Projekt sehen dürfen
      }
      for (const client of filtered) {
        if (!this.clients.has(client)) continue;
        let allowed = false;
        try {
          allowed = (await client.canSee?.(projectId)) === true;
        } catch {
          allowed = false; // im Zweifel nichts senden
        }
        if (allowed) this.deliver(client, text);
      }
    });
  }

  private deliver(client: UiClient, text: string): void {
    try {
      client.send(text);
    } catch {
      // Kaputte Verbindung: entfernen, die anderen bekommen die Nachricht trotzdem.
      this.clients.delete(client);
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
