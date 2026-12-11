# review.changes = auto: offene Punkte

Umgesetzt: `review.changes = auto` (Befunde mit `scope: "plan"` direkt nachbessern, sonst neuer Plan).

## Fragen

1. **Standard für neue Projekte per Seeding.** Die Registry behält den Standard `replan`, damit bestehende Projekte ohne gespeicherten Wert unverändert bleiben. `TaskService.createProject` schreibt für neue Projekte `review.changes = auto` in `settings.json` (sichtbar als Projektwert, auch im Verlauf). Nachteil: Ein späterer Wechsel des Registry-Standards erreicht diese Projekte nicht. Wenn der Registry-Standard auf `auto` wechseln soll, braucht es eine Migration, die bestehende Projekte ohne Wert vorher auf `replan` festschreibt. Importierte Projekte (0024) werden nicht angefasst (Import läuft nicht über `createProject`).
2. **Menschliche Reviews „Changes requested“ unter `auto`.** Sie sind nicht einordenbar (kein `scope`) und führen deshalb wie bei `replan` zu einem neuen Plan. Soll `auto` dort künftig die Befunde des Menschen nachbessern, wenn sie klein sind?
3. **Worker/Server-Reihenfolge.** Das strikte Schema des Servers lehnt `scope` eines nicht aktualisierten Servers ab: Server zuerst aktualisieren.
