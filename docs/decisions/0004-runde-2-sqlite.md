# Entscheidung 0004: Antworten auf die offenen Fragen aus Runde 2 (storage-sqlite)

Stand: 2026-12-06 · freigegeben durch den Betreiber. Diese Datei ist die Freigabe für die genannten Änderungen an `packages/plugin-sdk`.

1. **Treiber:** `better-sqlite3` bleibt. Er ist der Standardtreiber von Drizzle und hat fertige Binaries für die üblichen Plattformen (Windows, Linux, macOS; x64 und arm64). Wo keins passt (z. B. ein schlankes Docker-Image), installiert das Image die Build-Werkzeuge. Ein Wechsel auf `node:sqlite` wäre ein eigenes Storage-Plugin.
2. **Abhängigkeiten:** `drizzle-orm`, `better-sqlite3`, `drizzle-kit` (dev), `@types/better-sqlite3` (dev) und die Export-Bedingung `source` in `packages/core` sind akzeptiert.
3. **Mehrprozess-Test:** Ja, aber später: als Teil von Runde 9 (Ende-zu-Ende), wenn es einen Build-Schritt vor den Tests gibt. Bis dahin reicht der Test mit fremder offener Schreibtransaktion.
4. **`attempts` und Obergrenze:** Passt so. Die Obergrenze (Start: 3) setzt der Scheduler im Server; danach `fail()` ohne `retryAfter` und die Aufgabe geht mit `run-failed` bzw. `step-failed` nach `failed`.
5. **Fehlermeldung am Job:** Angenommen. `Job.lastError?: string` ist im SDK ergänzt.
6. **Abgelaufene Sperre:** Ja, abweisen. Sonst kann ein langsamer Worker einen Job als erledigt melden, den inzwischen ein anderer bearbeitet. SDK-Änderung:
   - `Job.lockToken?: string`, bei jeder Vergabe durch `claim` neu erzeugt (zufällig, z. B. UUID).
   - `complete(id, lockToken)` und `fail(id, lockToken, error, retryAfter?)` prüfen den Token in derselben Anweisung wie die Änderung (`WHERE id = ? AND lock_token = ? AND status = 'locked'`). Passt er nicht, werfen sie `LockLostError` (eigene Fehlerklasse im Plugin, mit Job-ID). Unbekannte ID bleibt `NotFoundError`.
   - Abschließen und Fehlschlagen setzen `lock_token` auf NULL.
7. **Löschen:** Kein `delete` in Phase 1. Wenn die UI „Projekt entfernen“ braucht, kommt ein Archivieren-Flag (eigene Entscheidung).
8. **Filter auf JSON-Feldern:** So lassen. Eigene Spalten kommen erst, wenn eine Abfrage sie braucht.
9. **Dateipfad:** Der Server bestimmt den Datenordner (Umgebungsvariable `QUINE_DATA_DIR`, Standard `./data`), legt ihn an und übergibt dem Plugin einen absoluten `path`. Das Plugin akzeptiert relative Pfade weiterhin (Tests, `:memory:`), der Server setzt aber immer einen absoluten. Umsetzung in Runde 3.

Der Standardpfad heißt nach der Umbenennung `data/quine.db`.
