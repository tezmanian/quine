# Review in Quine: Mergen von Hand, Auslegung der Prüfungen

Vorgabe der Freigabe: „Mergen“ in Quine nutzt dieselben Prüfungen wie der normale Merge. Umgesetzt in `AutoMerge.mergeByHand` (gleiche Warteschlange, gleicher `merge()`-Pfad). Zwei Stellen habe ich ausgelegt:

1. **`merge.auto`** schaltet die Automatik, nicht das Mergen von Hand: nicht geprüft. **`merge.maxPerDay = 0`** sperrt auch das Mergen von Hand (Blocker `daily-limit`; die frühere Auslegung entfällt); bei Werten > 0 zählen manuelle und automatische Merges zusammen gegen das Tageslimit.
2. **`merge.alwaysHuman`** und „mindestens 3000 Dateien“ gelten auch beim Mergen von Hand (wörtlich nach Vorgabe), obwohl dort ein Mensch entscheidet. Solche PRs mergt man im Hoster (die Meldung sagt das). Frage: Soll ein Maintainer sie in Quine mergen dürfen? Dann in `runByHand` den Block „Dateien“ entfernen.
3. Die Aktualität des Kopfes prüft `commitsBehindBase`, wenn das Plugin sie hat; `merge.updateBranch` löst beim Mergen von Hand nichts aus (kein Nachziehen im Hintergrund).
4. PR-Gruppen (0039): `ReviewChanges.group` ist die Einhängestelle für `pr-groups.json`; ohne sie gibt es nur den PR der Aufgabe. Die Reihenfolge ist die der Gruppe (`mergeOrder` gibt es im Server noch nicht).
