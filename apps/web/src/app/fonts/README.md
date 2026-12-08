# Schriften

Vorgesehen: **Inter** (Text) und **JetBrains Mono** (Nummern, Pfade, Logs) als selbst gehostete Variable-Fonts (woff2), je mit `OFL.txt`,
eingebunden mit `next/font/local` (`--font-inter`, `--font-mono`); kein `next/font/google`, kein Laden von Google zur Laufzeit.

**Stand:** Die Dateien fehlen noch. Die Sandbox hatte kein Netz, um sie aus den offiziellen Releases zu holen
(Inter: <https://github.com/rsms/inter/releases>, JetBrains Mono: <https://github.com/JetBrains/JetBrainsMono/releases>).
Bis dahin nennt `globals.css` die Schriften zuerst und fällt auf Systemschriften zurück. Siehe `inbox/2026-12-08-app-rahmen.md`.
