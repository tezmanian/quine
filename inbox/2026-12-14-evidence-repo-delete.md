# Evidence-Store: `Repo` ohne `delete`, kein Weg, ein Projekt zu löschen (Entscheidung 0043, Baustein A)

Beim Umsetzen von Baustein A sind zwei Lücken aufgefallen. Das SDK (`packages/plugin-sdk/src/index.ts`) bleibt unverändert; dies ist nur ein Vorschlag.

1. **`Repo<T>` hat kein `delete`** (nur `get`, `list`, `insert`, `update`). Einzelne Nachweise löscht der Server deshalb als **Löschmarker**: `source` wird `{ "version": 1, "kind": …, "deleted": true }`, Behauptung, Abdeckung und Grenzen werden geleert, die Datei im Datenordner wird entfernt. Der Datensatz bleibt; das passt zur Entscheidung („zitierte Nachweise erscheinen im Plan als gelöscht“), lässt aber leere Zeilen in `evidence` zurück.
2. **Der Server hat keinen Weg, ein Projekt zu löschen** (kein `projects.delete`, keine Route). „Löschen des Projekts löscht Nachweise und Dateien“ ist deshalb nur als Haken umgesetzt: `EvidenceStore.removeProject(projectId)` entfernt `<dataDir>/evidence/<projectId>` und setzt alle Nachweise des Projekts auf den Löschmarker. Er hängt an keinem Pfad, bis es einen Projekt-Löschweg gibt.

**Vorschlag (braucht Freigabe, weil es das SDK berührt):** `delete(id: Id): Promise<void>` an `Repo<T>` (optional, damit alte Storage-Plugins weiter laden) oder `evidence.deleteByProject(projectId)` am `StorageProvider`. Mit `delete` kann der Server Löschmarker nach einer Frist entfernen und beim Projekt-Löschen die Zeilen wirklich löschen. Dazu ein Projekt-Löschweg (Route, Rolle `admin`, Audit) als eigener Baustein, der `removeProject` aufruft.

**Offen:** Reicht der Löschmarker als Dauerlösung, oder soll ein Betreiber Zeilen endgültig entfernen können?
