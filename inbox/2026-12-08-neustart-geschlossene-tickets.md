# Neustart per Label bei abgebrochenen Tickets: geschlossenes Issue

Entscheidung 0025 (Label `quine:neustart`). `setStatus("cancelled")` schließt das GitHub-Issue (`not_planned`), und `listIssues` des Plugins fragt nur `state: "open"` ab. Ein Label an einem abgebrochenen (geschlossenen) Issue wird deshalb nie gesehen. Bei `failed` gibt es das Problem nicht (Issue bleibt offen).

Auch nach einem Neustart bleibt das Issue geschlossen („geschlossenes Issue wird nicht wieder geöffnet“, ARCHITECTURE.md).

Frage: Soll `listIssues` auch geschlossene Issues mit `quine:neustart` liefern (und `setStatus` bei nicht-endgültigem Status wieder öffnen)? Das ändert das Plugin `tracker-github-issues`, nicht das SDK. Bis dahin wirkt das Label zuverlässig nur bei `failed`; bei `cancelled` muss man das Issue selbst wieder öffnen.
