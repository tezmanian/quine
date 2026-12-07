import { randomBytes } from "node:crypto";

/** Wie lange ein Ticket gilt (Entscheidung 0013, Punkt 2). */
export const TICKET_TTL_MS = 60_000;

/** Woran ein Ticket (und damit die Verbindung) hängt: die Sitzung, mit der es geholt wurde. Leer beim UI-Token ohne Sitzung. */
export interface TicketBinding {
  sessionId?: string;
  userId?: string;
}

/**
 * Tickets für den WebSocket `/events`: Browser können dort keinen `Authorization`-Header setzen, und das UI-Token
 * darf nicht in eine URL. Die Web-UI holt sich deshalb über ihren Server (der das UI-Token kennt) ein Ticket:
 * zufällig, 60 Sekunden gültig, **einmal** nutzbar, nur im Arbeitsspeicher (nach einem Neustart sind alle ungültig).
 */
export class TicketStore {
  private readonly tickets = new Map<string, { expires: number; binding: TicketBinding }>();

  constructor(
    private readonly now: () => Date,
    private readonly ttlMs: number = TICKET_TTL_MS,
  ) {}

  issue(binding: TicketBinding = {}): { ticket: string; expiresAt: string } {
    this.purge();
    const ticket = randomBytes(24).toString("base64url");
    const expires = this.now().getTime() + this.ttlMs;
    this.tickets.set(ticket, { expires, binding });
    return { ticket, expiresAt: new Date(expires).toISOString() };
  }

  /** Gültig und noch nicht benutzt? Ein gültiges Ticket wird dabei verbraucht und liefert seine Bindung; sonst `undefined`. */
  consume(ticket: string | undefined): TicketBinding | undefined {
    if (ticket === undefined || ticket === "") return undefined;
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return entry !== undefined && entry.expires > this.now().getTime() ? entry.binding : undefined;
  }

  get size(): number {
    this.purge();
    return this.tickets.size;
  }

  private purge(): void {
    const now = this.now().getTime();
    for (const [ticket, { expires }] of this.tickets) if (expires <= now) this.tickets.delete(ticket);
  }
}
