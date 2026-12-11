import type { AuthStore, Id, Logger } from "@quine/plugin-sdk";
import type { Access } from "./access.js";
import type { Right, Role } from "./roles.js";

/** Tracker-Plugin → Anbieter der Identität (`UserIdentity.provider`). Andere Tracker haben keine Bindung an Konten. */
export const TICKET_PROVIDERS: Readonly<Record<string, string>> = {
  "@quine/plugin-tracker-github-issues": "github",
};

/** Ergebnis der Zuordnung eines Ticket-Logins (Entscheidung 0038, Abschnitt 4) */
export type TicketIdentity =
  | { kind: "none" }
  | { kind: "user"; userId: Id; disabled: boolean; can(right: Right): boolean };

export interface TicketIdentitiesDeps {
  /** Auth-Speicher des Storage-Plugins (ohne: es gibt keine Konten) */
  store?: Pick<AuthStore, "identities" | "users"> | undefined;
  access: Pick<Access, "can">;
  log?: Pick<Logger, "warn">;
  /** Überschreibt `TICKET_PROVIDERS` (Tests) */
  providers?: Readonly<Record<string, string>>;
}

/**
 * Ordnet Logins aus Tickets Benutzern zu: über die Identität (Anbieter + Login, ohne Beachtung der Schreibweise). Mit Benutzer
 * gelten dessen Rechte im Projekt (wie in der Web-UI), ein gesperrter Benutzer darf nichts. Mehrdeutig (mehrere Benutzer mit
 * demselben Login): fail closed, wie gesperrt.
 */
export class TicketIdentities {
  private readonly warned = new Set<string>();

  constructor(private readonly deps: TicketIdentitiesDeps) {}

  /** Gibt es für diesen Tracker überhaupt Konten (Speicher vorhanden und Anbieter bekannt)? */
  applies(trackerId: string): boolean {
    return this.deps.store !== undefined && (this.deps.providers ?? TICKET_PROVIDERS)[trackerId] !== undefined;
  }

  async resolve(trackerId: string, login: string, projectId: Id): Promise<TicketIdentity> {
    const store = this.deps.store;
    const provider = (this.deps.providers ?? TICKET_PROVIDERS)[trackerId];
    const wanted = login.trim().toLowerCase();
    if (!store || provider === undefined || wanted === "") return { kind: "none" };
    // Der Filter des Repos ist exakt (Groß-/Kleinschreibung): Login daher selbst vergleichen.
    const rows = (await store.identities.list({ provider })).filter((i) => i.login !== undefined && i.login.trim().toLowerCase() === wanted);
    if (rows.length === 0) return { kind: "none" };
    const userIds = [...new Set(rows.map((r) => r.userId))];
    if (userIds.length > 1) {
      const key = `${provider}:${wanted}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        this.deps.log?.warn("Mehrere Benutzer mit demselben Ticket-Login: niemand darf per Ticket handeln", { provider, login: wanted });
      }
      return { kind: "user", userId: userIds[0] as Id, disabled: true, can: () => false };
    }
    const userId = userIds[0] as Id;
    const user = await store.users.get(userId);
    if (!user) return { kind: "none" };
    const actor = { id: user.id, role: user.role as Role };
    return {
      kind: "user",
      userId,
      disabled: user.disabled,
      can: (right) => !user.disabled && this.deps.access.can(actor, right, projectId),
    };
  }
}
