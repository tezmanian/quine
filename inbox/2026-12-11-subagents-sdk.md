# Vorschlag: AgentTask.subagents (Entscheidung 0036 E)

`packages/plugin-sdk/src/index.ts` darf ich nicht ändern. Der Worker reicht die Grenze für Subagents bis dahin als lokale Erweiterung `AgentTask & { subagents?: { max: number } }` durch (`apps/worker/src/job.ts`, `runAgent`); Plugins ohne Kenntnis ignorieren das Feld, fehlt es, gelten Subagents als aus (fail closed).

**Vorschlag (additiv, optional):**
```ts
interface AgentTask { /* … */ subagents?: { max: number } }  // max: ganze Zahl 1–8
```
Dazu `tool_call.id`/`parentId` wie in `inbox/2026-12-11-sitzung-ereignisse.md`.
