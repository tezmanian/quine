# Vorschlag: AgentEvent für die Sitzungsansicht erweitern (gehört zu 0036 E, #272)

`packages/plugin-sdk/src/index.ts` darf ich nicht ändern. Die Sitzungsansicht (Web) leitet Schritte aus den heutigen Ereignissen ab; drei Dinge fehlen und werden in der UI als „nicht verfügbar“ gezeigt, nicht geraten:

1. **Ausgabe und Exit-Code** eines Werkzeugs (Befehl). Das Plugin sieht sie im `tool_result` (`translate.ts`, `user()`), gibt sie aber nicht weiter.
2. **Aufruf-ID und Eltern-ID**, damit Schritte eines Subagents (Werkzeug `Task`) eingerückt werden können (0036, Abschnitt 5, „Live-Log“).
3. **Dauer** je Werkzeugaufruf (statt der Näherung aus Zeitstempeln benachbarter Ereignisse).

**Vorschlag (additiv, alles optional):**
```ts
| { type: "tool_call"; name: string; input: unknown; id?: string; parentId?: string }
| { type: "tool_result"; id: string; ok: boolean; exitCode?: number; output?: string; durationMs?: number }
```
`output` gekürzt und maskiert wie bisher (`redact`, `clip`). Bis dahin liest `lib/agent-session.ts` die Felder `id`, `parentId`, `output`, `exitCode`, `durationMs` defensiv direkt am `tool_call`; mit dem Vorschlag als eigenes `tool_result` müsste `buildSession` es dem Aufruf per `id` zuordnen (kleine Anpassung).
Server-Speicherung: Größengrenze des Verlaufs (`truncated`) beachten, Ausgabe zählt dazu.
