# tracker-gitlab-issues: offene Punkte (Baustein C)

1. **Gemeinsamer Client:** `src/client.ts` ist nun in vier Paketen kopiert (scm-gitea, tracker-gitea-issues, scm-gitlab, tracker-gitlab-issues). Fehlerkorrekturen müssen in alle Kopien. Vorschlag: ein gemeinsames internes Paket für den Client, sobald Plugins sich ein Paket teilen dürfen (bisher importieren sich Plugins nicht gegenseitig).
2. **Konten-Bindung:** `TICKET_PROVIDERS` in `apps/server/src/ticket-identity.ts` kennt `gitlab-issues` nicht; `approvers`/`requesters` des Plugins wirken auch ohne sie sofort; die Bindung ordnet nur Logins Konten und deren Rechten zu. Nicht Teil von Baustein C; Vorschlag: eigener Baustein.
3. **Blocked-by-Zeilen und Rate-Limits:** Je Nummer in der Zeile ein `GET` (höchstens 50). Bei Rate-Limits schlagen alle Blocker-Abfragen des Tickets fehl (wie beim Gitea-Plugin). Soll stattdessen eine Sammelabfrage (`/issues?iids[]=…`) genutzt werden? Vorschlag: nach der manuellen Prüfung entscheiden.
4. **Netzfreigabe (Entscheidung 0011):** Wie bei `scm-gitlab` bleibt `permissions.network` leer, der Host kommt aus `baseUrl`; der Plugin-Host erzwingt die Netzliste nicht. Im PR-Text als Abweichung genannt.
5. **Echte Instanz:** Die manuelle Prüfung (Free und Premium) steht aus, siehe `plugins/tracker-gitlab-issues/VERIFIED.md`.
