# Offene Punkte: Logstufe im Worker und im Standard-Logger des PluginHost

- **Worker:** `apps/worker/src/log.ts` hat denselben Konsolen-Logger ohne Stufe und gibt `debug` immer aus. Läuft ein Plugin mit Octokit im Worker-Prozess, erscheinen die Octokit-Zeilen dort weiter. Soll der Worker `QUINE_LOG_LEVEL` ebenfalls lesen? (Auftrag war nur der Server.)
- **PluginHost:** Der Standard-Logger in `packages/core/src/plugin-host.ts` (`consoleLogger`) filtert nicht. Der Server übergibt einen eigenen, gefilterten Logger; wer den Host ohne eigenen Logger benutzt, sieht weiter alles. Soll die Stufe nach `packages/core` wandern, damit Server und Worker denselben Logger teilen?
