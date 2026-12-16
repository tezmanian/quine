# agent-gemini: offene Punkte (Entscheidung 0046, Baustein A)

Die Gemini CLI war in der Sandbox nicht installiert, es gab kein Netz und keine Anmeldung. Der Adapter ist nach Dokumentation gebaut; `plugins/agent-gemini/VERIFIED.md` trennt Belegtes von Annahmen.

1. **Echter Lauf fehlt.** Stream-Format (`stream-json`), Verhalten von `-p` mit stdin, Schlüsselnamen der `settings.json`, Quota-Wortlaut und Hosts sind Annahmen. Fixtures sind nachgebaut. Der Betreiber holt das mit `scripts/try-run.ts` nach.
2. **Konto-Login headless** ist nicht belegt; der API-Schlüssel (`GEMINI_API_KEY`) ist der Rückfall und im Adapter umgesetzt.
3. **Nicht Teil von Baustein A** (Folge-Bausteine B/C): Einstellungen und Texte (`settings.ts`, `settings.json` de/en, Fixture), Eintrag in der Agentenauswahl, Sandbox-Image mit `gemini` (Dockerfile in `plugins/sandbox-docker`), Einbindung in Worker und `doctor`, Betreiber-Doku. `plugins/agent-gemini` hat bewusst keine Einstellung, damit keine Einstellung ohne Text entsteht.
4. **Netz-Allowlist:** Die Hosts im Manifest sind geraten; weitere (z. B. `accounts.google.com`) ergänzt der Betreiber bei Bedarf über `QUINE_NETWORK_EXTRA`.
5. **Pnpm-Lockfile:** Ohne Netz konnte `pnpm install` nicht laufen; der Importer-Eintrag für `plugins/agent-gemini` in `pnpm-lock.yaml` wurde nach dem Muster von `agent-codex` von Hand ergänzt (identische Abhängigkeiten, `pnpm install --frozen-lockfile --offline` läuft durch).
6. **plugin-sdk:** Keine Lücke gefunden; keine Änderung nötig.
7. **Ladebedingung des Workers (Review-Befund):** `apps/worker/src/startup.ts` lud zusätzliche Agent-Plugins nur, wenn alle deklarierten Secrets gesetzt waren; damit war der Entweder-oder-Weg (Konto oder API-Schlüssel, Entscheidung 0046 Abschnitt 2) nie nutzbar. Jetzt genügt ein gesetztes Secret (für codex mit einem Secret unverändert); Test in `apps/worker/test/multi-agent.test.ts`. Plugins mit mehreren Pflicht-Secrets müssen das Fehlen über `detect()` melden. Weiterhin offen: Einbindung in `doctor` und Sandbox-Image (Bausteine B/C).
