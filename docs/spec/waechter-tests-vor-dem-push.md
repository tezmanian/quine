# Wächter-Tests vor dem Push (`pnpm test:guards`)

Viele rote CI-Läufe kamen von Vollständigkeits- und Spiegel-Tests (neue Route nicht in `ui-actions`, neues Feld im Export, Anzahl der Test-Plugins, fehlende Texte), die nach einem Konfliktlauf oder bei Teilläufen nicht mehr passten. Deshalb gibt es `pnpm test:guards`: ein schneller Satz, der genau diese Tests startet. Die Liste steht in `scripts/guards.txt` (ein Pfad je Zeile, alphabetisch, `#`-Kommentare erlaubt).

- **Ablauf:** Bau-, Fix-, Feedback-, Review-Agent-Fix- und Prüf-Nachbesserungsläufe führen `pnpm test:guards` vor dem Commit im Vordergrund aus (nicht im Hintergrund, nicht vorzeitig abbrechen); rot ⇒ beheben und wiederholen. Das Ergebnis (grün/rot, Dauer) steht in der Schlussmeldung. Konfliktläufe führen ihn vor dem Abschluss aus und prüfen nach der Auflösung zusätzlich `pnpm --filter <paket> typecheck` der betroffenen Pakete.
- **Bedingungen:** Der Auftrag steht nur im Prompt, wenn die Vorbereitung der Sandbox gelungen und `checks.mode` nicht `off` ist; er verlangt das Skript nur, wenn das Wurzel-`package.json` des Repos es kennt (andere Projekte bleiben unberührt). Plan-, Review- und Antwort-Prompts enthalten ihn nie.
- **Pflege:** Ein neuer Vollständigkeits- oder Spiegel-Test gehört in `scripts/guards.txt`. Der Test `apps/worker/test/guards-list.test.ts` findet gelöschte oder falsch sortierte Einträge, fehlende Einträge nicht.
- **Laufzeit:** Ziel unter 2 Minuten.
