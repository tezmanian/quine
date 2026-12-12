# Artefakte je Lauf: Entwurfsentscheidungen und offene Punkte

Zur Aufgabe „Artefakte je Lauf (Playwright-Berichte, Screenshots, Coverage)“. Nach `docs/decisions` habe ich nichts geschrieben (nur auf Anweisung).

## Getroffene Annahmen (bitte bestätigen oder korrigieren)

1. **Upload-Format: ein einziges ZIP** (`POST /worker/jobs/:id/artifacts`, `application/zip`, Token im Header), nicht je Datei. Grund: Ein Upload ersetzt den ganzen Satz atomar (Wiederholung des Jobs), ein Aufruf, ein Zeitlimit, eine Sperrverlängerung; kein Abschlussaufruf nötig, kein halber Satz bei Abbruch. Nachteil: Der Server hält das ZIP (≤ 50 MB + Köpfe) im Speicher; das tut er beim Skill-Upload ebenfalls.
2. **ZIP ohne neue Abhängigkeit.** Der Server nutzt das vorhandene `skill-zip.ts` (Leser mit Zip-Bomben-Grenzen) zum Entpacken und schreibt das Download-ZIP selbst als Strom (STORE, CRC aus `node:zlib`). Der Worker hat einen eigenen kleinen Schreiber (`apps/worker/src/artifacts.ts`), weil Worker und Server keinen Code teilen. Eine Bibliothek war nicht nötig. Das Zip-Format (kein Zip64) begrenzt auf < 4 GB, die Grenze liegt weit darunter.
3. **Zeitpunkt bei gescheiterten Läufen:** Es wird immer gesammelt (nach Agent und Prüfungen, vor `complete`/`fail`), weil Berichte gerade bei roten Läufen nützlich sind. Nicht bei Abbruch durch den Server (Sperre weg) und bei Limit-Pausen (der Lauf setzt später fort).
4. **Phase:** Der Server nimmt Artefakte nur für `build`-Jobs an (Nachbesserungen/Konfliktlauf sind `build` mit `fix`). Die Aufgabe sprach von „build/fix“; eine eigene Phase `fix` gibt es nicht.
5. **Löschen:** `DELETE /api/runs/:id/artifacts` verlangt dasselbe Recht wie das Löschen des Patches (`patch.delete`, Admin). Eine Schaltfläche in der Web-UI gibt es bewusst noch nicht (nicht verlangt); die UI-Aktion `deletePatch` deckt die Route schon ab.
6. **Export/Import** enthalten Artefakte **nicht** (nicht trivial: bis zu 50 MB je Lauf würden die Exportdatei stark vergrößern). Nach einem Import zeigt der Lauf daher keine Artefakte und auch nicht „gelöscht“.
7. **Aufbewahrung:** `RunFileKind` `artifacts`; `PrunedEntry.artifacts` ist optional (alte `runs-pruned.json` bleiben lesbar). Der Marker „Artefakte gelöscht“ erscheint auf der Laufkarte nur, wenn es tatsächlich Artefakte gab.
8. **Zeichen in Dateinamen:** Der Server lehnt Namen mit Steuerzeichen, `\`, `:`, `..`-/`.`-/leeren Segmenten, `.git`/`.quine` ab, erlaubt aber sonst auch Leerzeichen und Unicode (Playwright legt solche Ordner an). Der Worker lässt solche Dateien aus und zählt sie im Hinweis „übersprungen“.
9. **`GET /api/tasks/:id/runs`** liefert für `build`-Läufe jetzt `artifacts`/`artifactsDeleted`, damit die Laufkarte ohne zusätzliche Aufrufe auskommt (ein Verzeichnisdurchlauf je build-Lauf).

## Rest-Risiken

- **Secrets in Berichten:** Die Prüfung findet nur bekannte Secret-Werte (alle Kodierungen aus `encodingsOf`) in den Rohbytes. Komprimierte Formate (Playwright-Traces sind ZIPs, Videos, Bilder) oder zerstückelte/transformierte Werte erkennt sie nicht; Typmuster (`secrets.patterns`) werden bei Artefakten nicht angewandt (zu viele Fehlalarme in Berichten). Die Beschreibung der Einstellung und `SPEC.md` nennen das; wer Muster setzt, gibt die Dateien allen Betrachtern des Laufs frei.
- **Aktive Inhalte:** HTML/SVG/JS werden nur als Download geliefert (attachment, octet-stream, nosniff, CSP sandbox). Wer eine heruntergeladene Datei lokal im Browser öffnet, führt sie dort aus – das liegt außerhalb von Quine.
- **Plattenbedarf:** bis 50 MB je Lauf; die Aufbewahrung (`runs.retentionDays*`, `runs.maxTotalMb`) greift. Wer viele Läufe aufbewahren will, sollte `runs.maxTotalMb` bewusst setzen.
- **Lange Läufe:** Das Sammeln und Hochladen verlängert die Laufzeit nach den Prüfungen; das Hochladen hat das Zeitlimit des Patch-Uploads (5 Minuten), die Sperre wird mit dem Upload verlängert.
