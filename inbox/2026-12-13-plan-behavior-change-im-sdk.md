# Vorschlag: `behaviorChange` als Feld von `Plan` im Plugin-SDK

Stand: 2026-12-13, Aufgabe „Doku-Prüfung der Scorecard bei reinen Umbauten nicht gelb werten“.

Der Planer meldet `behaviorChange` (`false` = reiner Umbau). Da `packages/plugin-sdk/src/index.ts` und das SQLite-Schema nicht geändert werden dürfen, merkt der Server das Flag je Plan-ID in `<dataDir>/quality.json` (`planFlags`).

Vorschlag: `Plan` um das optionale Feld `behaviorChange?: boolean` erweitern und im SQLite-Schema (Spalte `behavior_change`, nullable) ablegen. Dann entfallen `planFlags`, `QualityScorecard.recordPlanFlag` und die Verdrahtung in `PlanVariants`; Export/Import (`transfer/format.ts`) würden das Feld mitführen.
