# Codex mit Abo: offene Punkte

Zum Plugin `plugins/agent-codex` (Frage an den Betreiber; **kein Blocker**, laut Freigabe).

## 1. Nutzungsbedingungen des ChatGPT-Abos

Dürfen die Bedingungen des ChatGPT-Abos einen automatisierten Betrieb abdecken: die CLI headless auf einem Server, die Anmeldung (`auth.json`) in Sandboxes, mehrere parallele Läufe mit demselben Konto? Das konnte hier nicht geprüft werden (kein Zugang zu den Bedingungen im Wortlaut, kein Abo). Bitte vor dem produktiven Einsatz klären.

## 2. Token-Rotation und parallele Läufe (nicht belegt)

Jeder Lauf bekommt eine **Kopie** von `auth.json` in einem frischen `CODEX_HOME` (nicht beschreibbar eingehängt, kein Rückschreiben, Original bleibt unverändert). Wenn die CLI das Refresh-Token in der Sandbox rotiert, kann das Original danach serverseitig ungültig sein; parallele Läufe teilen dasselbe Original. Ob das passiert, zeigt erst ein echter Lauf (`pnpm --filter @quine/plugin-agent-codex try-run`, siehe `VERIFIED.md`). Bis dahin: bei „Token expired“ neu anmelden (`codex login`) und `CODEX_AUTH_JSON` ersetzen; im Zweifel `worker.concurrency` auf 1 stellen.

## 3. Netz-Hosts

Freigegeben sind `api.openai.com` und `chatgpt.com`. Ob die Token-Erneuerung `auth.openai.com` braucht, ist nicht belegt und deshalb nicht freigegeben; falls der echte Lauf daran scheitert, über `QUINE_NETWORK_EXTRA` ergänzen (oder das Manifest anpassen).

## 4. Wortlaut des Abo-Limits

Das Plugin erkennt „hit your usage limit“ (aus den Zeichenketten der Binärdatei 0.174.0) und meldet `usage.limitHit`, liest aber kein `resetsAt`. Nach dem ersten echten Limit den Wortlaut als Fixture aufnehmen und die Zeit auswerten.
