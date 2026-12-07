"use client";

import { useState } from "react";
import { logoutAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { ROLE_LABEL } from "@/lib/permissions";
import type { UserRoleName } from "@/lib/types";
import { useEvents } from "./events-provider";

/** Anfangsbuchstaben als Ersatz, wenn kein Bild da ist oder nicht lädt. */
export const initials = (name: string): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("") || "?";

/**
 * Benutzer in der Kopfzeile: Avatar, Name, Rolle (als Text, nicht nur Farbe) und Abmelden. Vor dem Abmelden schließt der Browser
 * seine Live-Verbindung; der Server beendet Verbindungen einer beendeten Sitzung nicht von sich aus (eigenes Ticket).
 */
export function UserMenu({ name, role, avatarUrl }: { name: string; role: UserRoleName; avatarUrl?: string | undefined }) {
  const { disconnect } = useEvents();
  const [broken, setBroken] = useState(false);
  return (
    <div className="ml-auto flex items-center gap-3" data-testid="user-menu">
      {avatarUrl && !broken ? (
        // Fremder Host (z. B. avatars.githubusercontent.com): ohne Referrer laden, bei Fehler Initialen zeigen.
        // eslint-disable-next-line @next/next/no-img-element -- bewusst kein next/image: keine Hostliste nötig
        <img src={avatarUrl} alt={`Avatar von ${name}`} width={28} height={28} referrerPolicy="no-referrer" className="h-7 w-7 rounded-full" onError={() => setBroken(true)} />
      ) : (
        <span aria-hidden="true" className="flex h-7 w-7 items-center justify-center rounded-full bg-muted text-xs font-medium">
          {initials(name)}
        </span>
      )}
      <span className="text-sm">
        <span className="font-medium" data-testid="user-name">
          {name}
        </span>{" "}
        <span className="text-muted-foreground" data-testid="user-role">
          ({ROLE_LABEL[role]})
        </span>
      </span>
      <form action={logoutAction} onSubmit={() => disconnect()}>
        <Button type="submit" variant="ghost" size="sm" data-testid="logout">
          Abmelden
        </Button>
      </form>
    </div>
  );
}
