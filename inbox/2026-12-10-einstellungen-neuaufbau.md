# Einstellungen: Neuaufbau des Formulars und Live-Refresh

Befund (Aufgabe Punkt 4): `/events` wird in `apps/web/src` von `LiveRefresh` (Board, Aufgabe, Worker) und `SidebarRefresh` (Seitenleiste, auf jeder Seite, auch den Einstellungen; zusätzlich alle 60 s und bei Sichtbarwerden) mit `router.refresh()` beantwortet. Das liefert neue Props an `SettingsForm`. Der Dirty-Schutz (`appliedFormVersion`) wendet eine neue Version nur an, wenn seit dem letzten Absenden nicht eingegeben wurde; Tests in `settings-form-resave.test.tsx`.

Offen: Wurde nach dem Absenden nichts mehr eingegeben, bleibt der Merker `dirty = false`; ein Refresh baut dann neu auf – gewollt. Wird dagegen eingegeben und nie erneut gespeichert, zeigt das Formular einen veralteten Server-Stand (z. B. Änderung durch einen anderen Nutzer) bis zum nächsten Absenden oder Neuladen. Ein Hinweis „Stand hat sich geändert“ wäre denkbar; hier nicht umgesetzt.
