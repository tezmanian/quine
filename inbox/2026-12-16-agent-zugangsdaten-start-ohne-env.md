# Frage: Start eines Workers ohne `.env`-Wert für den Agenten (Entscheidung 0048, Baustein B)

**Stand:** Der Worker übernimmt Tresor-Werte erst beim Claim eines Jobs. Beim Start lädt `prepareWorker` Agent-Plugins aber nur, wenn ihr Secret in der Umgebung (`.env`) gesetzt ist (`extraAgentPlugins`) bzw. `detect()` des Standard-Agenten besteht nur mit dem `.env`-Wert (`QUINE_AGENT_PLUGIN` = claude-code verlangt `CLAUDE_CODE_OAUTH_TOKEN`).

**Folge:** Ein frischer Worker, dessen Zugangsdaten nur im Tresor stehen, startet das Agent-Plugin nicht (Codex wird nicht geladen, claude-code bricht den Start ab). Entscheidung 0048 sagt „`.env` bleibt Fallback“; der Tresor allein reicht deshalb noch nicht für einen Worker ohne jeden `.env`-Wert.

**Vorschlag (nicht umgesetzt, bräuchte eine Entscheidung):**
1. Agent-Plugins laden, wenn der Server für den Namen einen Tresor-Wert meldet (Rückkanal wie `agentSecretsEnv`, nur Namen), oder
2. `detect()` und Laden nicht an die Umgebung koppeln und den Fehler erst beim Lauf melden (fail closed).

Bis dahin: in der `.env` ein Platzhalter-Wert genügt nicht (er würde als Fallback gelten); der Betreiber setzt den Wert weiterhin in der `.env` und stellt später um.
