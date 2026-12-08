# App-Rahmen: offene Punkte

1. ~~Schriften fehlen.~~ Erledigt im PR: Dateien aus den npm-Paketen von Fontsource (siehe `apps/web/src/app/fonts/README.md`), eingebunden mit `next/font/local`.
2. **Chip für „Fehler“** ist in der Aufgabe nicht vorgegeben: gewählt `#FEE2E2/#991B1B` (Kontrast > 4,5:1). Prio 0 (`#FFEDD5/#9A3412`) ist als Gruppe `prio0` vorhanden, aber keinem Aufgabenstatus zugeordnet; wann „Prio 0“ gilt, ist offen.
3. **Zuordnung Status → Gruppe:** `new`, `triage`, `planning`, `cancelled` = Plan; `waiting-for-info`, `awaiting-approval`, `approved` = wartet; `queued`, `running` = läuft; `in-review` = Prüfung; `done` = erledigt; `failed`, `rejected` = Fehler. Bitte prüfen.
4. **Worker-Belegung bei mehreren Workern:** gezählt wird „Worker mit mindestens einem Job von allen erreichbaren Workern“. Die Jobs stammen aus `GET /api/settings` (jede Rolle darf es lesen; schlägt der Abruf fehl: „Worker: unbekannt“). Kapazität (`worker.concurrency`) wird nicht einbezogen.
5. **Nicht ausgeführt:** Die Sandbox hatte keine Pakete (`pnpm install --offline` scheitert), daher liefen weder vitest noch typecheck noch `next build`; das prüft die CI.
