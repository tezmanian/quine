# Entscheidung 0003: Name „Quine“ und CI

Stand: 2026-12-06 · freigegeben durch den Betreiber.

1. **Name:** Das Projekt heißt Quine (ein Programm, das sich selbst reproduziert). Paket-Scope `@quine/…`, Plugin-Manifest `quine-plugin.json`, Repo `tezmanian/quine`. Ältere Entscheidungen behalten die damaligen Namen als historischen Stand.
2. **Typnamen bleiben:** `FactoryEvent`, `FactoryError` usw. bleiben unverändert, weil sie Rollen im System beschreiben (die „Factory“ ist das, was Quine ist), nicht den Produktnamen.
3. **CI:** Jeder Pull Request und jeder Push auf `main` führt `pnpm typecheck` und `pnpm test` in GitHub Actions aus. Ein PR wird nur gemergt, wenn die CI grün ist.
