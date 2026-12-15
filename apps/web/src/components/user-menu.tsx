"use client";

import Link from "next/link";
import { useState } from "react";
import { logoutAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/provider";
import { roleLabel } from "@/lib/permissions";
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
 * Benutzer am Fuß der Seitenleiste: Avatar, Name, Rolle (als Text, nicht nur Farbe) und Abmelden. Vor dem Abmelden schließt der Browser
 * seine Live-Verbindung; der Server beendet Verbindungen einer beendeten Sitzung nicht von sich aus (eigenes Ticket).
 * Mit `withTestIds` (auth-Plugin) trägt der Block die Testkennungen `user-menu`, `user-name`, `user-role`, `logout`.
 */
export function UserMenu({ name, role, avatarUrl, withTestIds = true }: { name: string; role: UserRoleName; avatarUrl?: string | undefined; withTestIds?: boolean }) {
  const { disconnect } = useEvents();
  const t = useT();
  const [broken, setBroken] = useState(false);
  const id = (value: string): { "data-testid": string } | Record<string, never> => (withTestIds ? { "data-testid": value } : {});
  return (
    <div className="space-y-2" {...id("user-menu")}>
      <div className="flex items-center gap-3">
        {avatarUrl && !broken ? (
          // Fremder Host (z. B. avatars.githubusercontent.com): ohne Referrer laden, bei Fehler Initialen zeigen.
          // eslint-disable-next-line @next/next/no-img-element -- bewusst kein next/image: keine Hostliste nötig
          <img src={avatarUrl} alt={t("nav.avatarOf", { name })} width={32} height={32} referrerPolicy="no-referrer" className="h-8 w-8 shrink-0 rounded-full" onError={() => setBroken(true)} />
        ) : (
          <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-border text-xs font-medium">
            {initials(name)}
          </span>
        )}
        <span className="min-w-0 text-sm leading-tight">
          <span className="block truncate font-medium" {...id("user-name")}>
            {name}
          </span>
          <span className="block text-muted-foreground" {...id("user-role")}>
            {roleLabel(role, t)}
          </span>
        </span>
      </div>
      {withTestIds && (
        <>
        <Link href="/profile/api-tokens" className="block text-sm text-muted-foreground underline-offset-2 hover:underline" data-testid="api-tokens-link">
          {t("apiTokens.menu")}
        </Link>
        <Link href="/profile/chat" className="block text-sm text-muted-foreground underline-offset-2 hover:underline" data-testid="chat-accounts-link">
          {t("chatAccounts.menu")}
        </Link>
        </>
      )}
      <form action={logoutAction} onSubmit={() => disconnect()}>
        <Button type="submit" variant="outline" size="sm" className="w-full" {...id("logout")}>
          {t("common.logout")}
        </Button>
      </form>
    </div>
  );
}
