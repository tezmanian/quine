"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { isValidTimeZone, TIMEZONE_COOKIE } from "@/i18n/timezone";

/**
 * Setzt die Zeitzone des Browsers als Cookie, wenn sie fehlt oder abweicht, und lädt die Seite einmal neu, damit der Server
 * in dieser Zone rendert. Läuft nur einmal je Sitzung (sessionStorage), damit nie eine Schleife entsteht.
 */
export function TimeZoneSync({ current, isFallback = false }: { current: string; isFallback?: boolean }) {
  const router = useRouter();
  useEffect(() => {
    let zone: string | undefined;
    try {
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      return;
    }
    // Gleiche Zone nur dann überspringen, wenn sie nicht bloß der UTC-Rückfall ist (Browser in UTC: Cookie trotzdem setzen).
    if (!isValidTimeZone(zone) || (zone === current && !isFallback)) return;
    const has = document.cookie.split("; ").some((c) => c === `${TIMEZONE_COOKIE}=${encodeURIComponent(zone)}`);
    document.cookie = `${TIMEZONE_COOKIE}=${encodeURIComponent(zone)}; path=/; max-age=31536000; samesite=lax`;
    let tried = false;
    try {
      tried = window.sessionStorage.getItem(TIMEZONE_COOKIE) === zone;
      window.sessionStorage.setItem(TIMEZONE_COOKIE, zone);
    } catch {
      tried = has;
    }
    if (!tried) router.refresh();
  }, [current, isFallback, router]);
  return null;
}
