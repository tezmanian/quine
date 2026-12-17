# Überblick

```
Browser ──► apps/web (Next.js, :3000) ──REST──► apps/server (:3001) ──Jobs/Ereignisse über API──► apps/worker
   └──────── WebSocket mit Ticket ────────────────┘
                                   │                                         │
                                   ├─ packages/core (Plugin-Host, Workflows) ├─ Sandbox je Lauf (Docker, Git-Worktree)
                                   └─ Storage-Plugin (SQLite)                └─ Agent-CLI mit Abo + MCP-Werkzeuge
```

- **Server** ist der einzige Schreiber der Datenbank und der einzige, der Jobs aus der Job-Tabelle zuteilt.
- **Worker** läuft dort, wo die Agent-CLIs angemeldet sind (Rechner oder eigener Server). Er braucht keinen Datenbankzugang.
- **Plugins** werden vom Plugin-Host im Server geladen. Agent- und Sandbox-Plugins werden zusätzlich im Worker geladen.
