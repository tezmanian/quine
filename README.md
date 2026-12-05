# Software Factory

Phase-0-Startpaket: Spezifikation, Architektur, Agent-Regeln und Plugin-Interfaces. Craft Anything baut daraus Phase 1.

## 1. Voraussetzungen

- Node 22+, pnpm, Git, Docker
- Rust (für Craft Anything)
- Claude Code installiert und einmal mit deinem Abo angemeldet: `claude` starten, Login abschließen

## 2. Repo anlegen

```bash
cd software-factory
git init && git add . && git commit -m "Phase 0: Spezifikation und Plugin-Interfaces"
pnpm install
pnpm typecheck        # prüft die Interfaces
```

Dann ein privates Repo bei GitHub anlegen und pushen.

## 3. Phase 0 abschließen (du)

- `SPEC.md` und `packages/plugin-sdk/src/index.ts` lesen und anpassen. Die Interfaces sind der Vertrag für alles Weitere.
- Tor: Du bist mit Scope und Interfaces einverstanden.

## 4. Craft Anything installieren

```bash
git clone https://github.com/storytold/craft-anything
cd craft-anything
cargo install --path apps/craft-anything-cli
```

Vorher die aktuelle README prüfen: Das Projekt ist eine frühe Alpha, Befehle können sich ändern.

## 5. Phase 1 bauen, ein Baustein pro Runde

Reihenfolge und Prompts stehen in `prompts/phase-1.md`. Jede Runde:

```bash
craft-anything-cli rebuild - "$(cat prompts/01-core.md)" --continue-in ./software-factory
```

Nach jeder Runde: Tests laufen lassen, `inbox/` lesen, Diff ansehen, committen.

Alternativ ohne Craft Anything: dieselben Prompts direkt in Claude Code im Repo-Ordner.

## 6. Übergabe

Wenn eine Chat-Aufgabe in einem Test-Repo einen Pull Request mit grünen Tests erzeugt, ist Phase 1 fertig. Ab dann kommen alle Aufgaben als Issues in die Factory selbst.
