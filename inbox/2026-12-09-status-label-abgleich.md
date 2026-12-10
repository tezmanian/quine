# Status-Label-Abgleich: offene Fragen

- **Von Hand wieder geöffnete, erledigte Aufgaben (entschieden, Freigabe #56):** Aufgaben im Endzustand (`done`, `cancelled`) gleicht `reconcileStatusLabel` nicht ab. Ein wieder geöffnetes Issue wird weder erneut geschlossen noch umgelabelt; es gibt nur ein debug-Log.
- **Format `quine:<status>`:** Der Abgleich setzt das Label-Format des GitHub-Plugins voraus (wie schon die Entscheidungs-Labels im Server). Ein Tracker mit anderem Format bekäme in jeder Runde ein `setStatus`. Soll das SDK dafür ein Merkmal bekommen (z. B. `TrackerProvider.statusLabel(status)`)? SDK bleibt unverändert, daher nur Vorschlag.
- **Mehrlast:** Der volle Abgleich fragt alle 30 Minuten ohne `since` ab (GitHub: 100 Issues je Seite) und führt für jedes offene Issue `accept`/Entscheidungsprüfung aus. Bei sehr vielen offenen Issues könnte das Rate-Limit knapp werden; ggf. Takt konfigurierbar machen.
