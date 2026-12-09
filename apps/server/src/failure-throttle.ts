import { createHash } from "node:crypto";

/** Wie lange derselbe Fehler stumm bleibt, bevor er erneut gemeldet wird. */
export const REPEAT_AFTER_MS = 60 * 60 * 1000;

const digest = (message: string): string => createHash("sha256").update(message).digest("hex");

/**
 * Meldet einen dauerhaft wiederkehrenden Fehler je Schlüssel nur einmal: erneut erst, wenn sich der Text ändert oder eine Stunde
 * vergangen ist. Nur im Speicher; vom Text wird nur ein Hash gehalten (er kann Geheimnisse enthalten, bevor er geschwärzt wird).
 */
export class FailureThrottle {
  private readonly known = new Map<string, { hash: string; at: number }>();

  constructor(private readonly now: () => Date) {}

  shouldReport(key: string, message: string): boolean {
    const hash = digest(message);
    const at = this.now().getTime();
    const last = this.known.get(key);
    if (last && last.hash === hash && at - last.at < REPEAT_AFTER_MS) return false;
    this.known.set(key, { hash, at });
    return true;
  }

  /** Der Schlüssel läuft wieder: gibt zurück, ob er als fehlerhaft bekannt war. */
  recovered(key: string): boolean {
    return this.known.delete(key);
  }

  /** Wie `recovered` für alle Schlüssel mit diesem Anfang; gibt zurück, ob es einen gab. */
  recoveredPrefix(prefix: string): boolean {
    let any = false;
    for (const key of [...this.known.keys()]) {
      if (key.startsWith(prefix)) {
        this.known.delete(key);
        any = true;
      }
    }
    return any;
  }
}
