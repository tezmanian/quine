import { randomBytes } from "node:crypto";

/** Wie lange ein Ticket gilt (Entscheidung 0013, Punkt 2). */
export const TICKET_TTL_MS = 60_000;

/**
 * Tickets für den WebSocket `/events`: Browser können dort keinen `Authorization`-Header setzen, und das UI-Token
 * darf nicht in eine URL. Die Web-UI holt sich deshalb über ihren Server (der das UI-Token kennt) ein Ticket:
 * zufällig, 60 Sekunden gültig, **einmal** nutzbar, nur im Arbeitsspeicher (nach einem Neustart sind alle ungültig).
 */
export class TicketStore {
  private readonly tickets = new Map<string, number>();

  constructor(
    private readonly now: () => Date,
    private readonly ttlMs: number = TICKET_TTL_MS,
  ) {}

  issue(): { ticket: string; expiresAt: string } {
    this.purge();
    const ticket = randomBytes(24).toString("base64url");
    const expires = this.now().getTime() + this.ttlMs;
    this.tickets.set(ticket, expires);
    return { ticket, expiresAt: new Date(expires).toISOString() };
  }

  /** Gültig und noch nicht benutzt? Ein gültiges Ticket wird dabei verbraucht. */
  consume(ticket: string | undefined): boolean {
    if (ticket === undefined || ticket === "") return false;
    const expires = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return expires !== undefined && expires > this.now().getTime();
  }

  get size(): number {
    this.purge();
    return this.tickets.size;
  }

  private purge(): void {
    const now = this.now().getTime();
    for (const [ticket, expires] of this.tickets) if (expires <= now) this.tickets.delete(ticket);
  }
}
