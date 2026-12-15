# Betriebs-Diagnose: ausgebliebener Rerun nach #489

Die Ursache vom 15.12. (04:24, kein Rerun nach dem Auto-Merge von #489) lässt sich aus dem Repo nicht bestimmen. Bitte prüfen:

- Server-Log um 03:24 UTC nach „Neustart der roten Läufe von main fehlgeschlagen“ bzw. „werden einmal neu gestartet“ durchsuchen. Neu: bei an der Einstellung und fehlender Methode steht eine Warnung „keine Methode rerunCommitChecks“ im Log.
- Exportiert das `scm-github` im Server-Image `rerunCommitChecks`? (Alter Plugin-Stand im Image?)
- Hat das Token Actions „Read and write“?

Code-Befund: Bisher kehrte `rerunCommitChecks` ohne gefundenen Lauf still zurück und galt als „Rerun gestartet“; fehlende Methode und Fehler standen nur im Log. Jetzt gibt das Plugin die Zahl zurück, und alle drei Fälle erscheinen im Alarm („Rerun nicht verfügbar“ / „Rerun nicht möglich: …“). Das SDK bleibt unverändert; der Rückgabewert ist wie die Methode selbst eine Zusatzmethode außerhalb des SDK.
