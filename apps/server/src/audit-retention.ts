import type { Logger } from "@quine/plugin-sdk";
import type { AuditLog } from "./audit-log.js";
import { REGISTRY, type IntSettingDef, type SettingsService } from "./settings.js";

/**
 * Aufbewahrung des Audit-Logs: Einmal kurz nach dem Start und dann alle 24 Stunden (Sache von `quine.ts`) löscht `run` die
 * Tagesdateien, die ganz vor der Frist `audit.retentionDays` liegen (Standard 180 Tage). Fehler gehen an `reportError`.
 */

export const AUDIT_RETENTION_DELAY_MS = 120_000;
export const AUDIT_RETENTION_INTERVAL_MS = 24 * 60 * 60_000;

const DAYS = ((): IntSettingDef => {
  const def = REGISTRY.find((e): e is IntSettingDef => e.key === "audit.retentionDays" && e.type === "int");
  if (!def) throw new Error("Einstellung audit.retentionDays fehlt im Register");
  return def;
})();

export interface AuditRetentionDeps {
  audit: Pick<AuditLog, "prune">;
  settings: Pick<SettingsService, "resolve">;
  log: Logger;
}

export class AuditRetention {
  private running = false;

  constructor(private readonly deps: AuditRetentionDeps) {}

  /** Ein Durchlauf; gibt die Zahl der gelöschten Tagesdateien zurück. Läuft nie doppelt. */
  async run(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const days = this.deps.settings.resolve(DAYS).value;
      const removed = await this.deps.audit.prune(days);
      if (removed > 0) this.deps.log.info("Audit-Log aufgeräumt", { files: removed, days });
      return removed;
    } finally {
      this.running = false;
    }
  }
}
