# Monorepo

```
apps/
  web/        Next.js 16 App Router, Tailwind, shadcn/ui (Port 3000)
  server/     Node 22+, TypeScript, Hono, WebSocket (Port 3001)
  worker/     Node 22+, TypeScript
  cli/        `pnpm quine`: Start, doctor, Abnahme (Node 22+, TypeScript)
packages/
  plugin-sdk/ Interfaces (Vertrag, nur mit Freigabe ändern)
  core/       Plugin-Host, Event-Bus, Workflow-Engine
plugins/
  agent-claude-code/
  agent-codex/
  agent-gemini/
  auth-github/
  auth-local/
  auth-oidc/
  chat-discord/
  chat-matrix/
  chat-slack/
  chat-telegram/
  chat-teams/
  sandbox-docker/
  scm-gitea/
  scm-github/
  scm-gitlab/
  storage-sqlite/
  tracker-gitea-issues/
  tracker-github-issues/
  tracker-gitlab-issues/
```

Werkzeuge: pnpm-Workspaces, TypeScript strict, vitest, eslint, Playwright für die UI.

## Wächter-Tests (`scripts/test-guards.mjs`, `scripts/guards.txt`)

`pnpm test:guards` liest `scripts/guards.txt` (Vollständigkeits- und Spiegel-Tests, ein Pfad je Zeile, alphabetisch), bricht ab, wenn eine Datei fehlt, gruppiert die Pfade je Paket und startet je Paket `vitest run <dateien>` im Vordergrund; Exit-Code ungleich 0, sobald ein Paket rot ist, am Ende eine Zeile mit Ergebnis und Laufzeit. Der Worker-Prompt-Baustein `guardsOrder` (`apps/worker/src/prompts.ts`) verlangt den Lauf vor dem Commit in build, fix, feedback, review-agent-fix und checks-fix (bei Konflikten vor dem Abschluss, plus Typecheck der betroffenen Pakete), nur bei gelungener Vorbereitung, `checks.mode` ≠ off und wenn das Repo das Skript kennt. Neue Vollständigkeits-/Spiegel-Tests gehören in die Liste; `apps/worker/test/guards-list.test.ts` prüft nur, dass die Einträge existieren, eindeutig und sortiert sind.
