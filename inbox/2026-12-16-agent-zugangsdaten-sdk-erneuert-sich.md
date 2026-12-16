# Vorschlag: Merkmal „erneuert sich“ je Secret im Plugin-SDK (Entscheidung 0048)

Stand: 2026-12-16 · Anlass: Baustein A der Entscheidung 0048 (Server).

## Lage

Ob ein Zugangswert nach dem Lauf zurückgegeben werden muss (Codex `auth.json`, `CODEX_AUTH_JSON`), steht nicht im SDK. Der Server kennt es fest über die Liste `ROTATING_SECRETS` in `apps/server/src/agent-secrets.ts` (Entscheidung 0048, Abschnitt 8). `packages/plugin-sdk/src/index.ts` bleibt unverändert.

## Vorschlag (nur wenn weitere Agenten sich erneuern)

Im Manifest unter `permissions` ein optionales Feld, z. B. `rotatingSecrets?: string[]` (Teilmenge von `secrets`). Der Server läse die Liste dann aus dem Manifest statt aus `ROTATING_SECRETS`; die Form der Prüfung (`checkRefreshedValue`) bliebe agentenspezifisch und müsste je Name wählbar werden.

## Entscheidung nötig

- Reicht die feste Liste, bis ein zweiter Agent sich erneuert?
- Soll die Prüfung der Form je Name im Server bleiben oder ebenfalls im Manifest stehen?
