# CI-Prüfung des Sandbox-Images (Chromium/Playwright) und Größe

`.github/workflows/ci.yml` habe ich **bewusst nicht geändert**: Das Token des Workers hat kein Recht „Workflows“ (siehe #65). Der Image-Bau und der Selbsttest laufen deshalb in der CI erst, wenn jemand den Schnipsel unten von Hand in den Job `deploy` übernimmt. Bis dahin ist der Bau des Images mit Chromium **nicht ausgeführt und nicht getestet** (die Entwicklungs-Sandbox hat kein Docker und kein Netz); `plugins/sandbox-docker/test/image.test.ts` prüft nur den Inhalt des Dockerfiles.

## Vorschlag: Schritte im Job `deploy` (nach `docker build -f deploy/Dockerfile …`)

```yaml
      - name: Sandbox-Image bauen
        run: docker build -t quine-sandbox:ci plugins/sandbox-docker/image
      - name: Größe des Sandbox-Images
        run: |
          docker image inspect --format 'quine-sandbox:ci {{.Size}} Bytes' quine-sandbox:ci
          docker images quine-sandbox:ci
      - name: Playwright im Image
        run: docker run --rm quine-sandbox:ci playwright --version
      - name: Selbsttest (Chromium headless, Minimal-Seite)
        run: docker run --rm quine-sandbox:ci sh /opt/quine/selftest.sh
```

Der `timeout-minutes` des Jobs (30) sollte reichen; der Bau mit Chromium dauert einige Minuten länger.

## Abwägung: Größe gegen weniger rote CI-Läufe

- Am 9.12. waren 13 von 16 roten Läufen mit dem Job `e2e` verbunden; der Agent konnte e2e-Specs bisher nie ausführen. Jede Runde kostet einen CI-Lauf, eine Reparatur und oft einen Review-Befund.
- Kosten: Chromium und die apt-Abhängigkeiten (`--with-deps`) machen das Image grob 400 bis 700 MB größer (**nicht gemessen**), Bauzeit und Plattenplatz je Worker wachsen; das Image wird nur einmal gebaut und von allen Sandboxes geteilt.
- Ich halte das für vertretbar. Wächst das Image deutlich über die Schätzung, wäre die Alternative ein **zweites Image nur für Projekte mit e2e**, eine Einstellung je Projekt (z. B. `sandbox.image`, Standard `quine-sandbox`, mit e2e `quine-sandbox-e2e` als Aufsatz `FROM quine-sandbox` plus Chromium). Dafür bräuchte es eine Projekteinstellung, die den Image-Namen an `sandbox.create` (`image` gibt es dort schon) durchreicht, und im Plugin ein zweites Bauziel. Ich habe das nicht umgesetzt, solange es keine Messung gibt; `packages/plugin-sdk/src/index.ts` bleibt unberührt.

## Offene Punkte

1. **`--no-sandbox`:** Nicht gesetzt. Ob Chromium im Container (readOnlyRootfs, ohne zusätzliche Rechte, kleines `/dev/shm`) ohne `--no-sandbox` startet, ließ sich ohne Docker nicht prüfen. Scheitert `selftest.sh`, wäre die Reihenfolge: größeres `/dev/shm` bzw. `--disable-dev-shm-usage` in der Projekt-Config des Repos; `--no-sandbox` nur dort und mit Begründung im PR, nicht global.
2. **Playwright-Version:** `ARG PLAYWRIGHT_VERSION` muss zu `@playwright/test` im Lockfile passen (der Test vergleicht beide). Ein Renovate-Update des Repos braucht dann ein neues Image (und `IMAGE_VERSION`/`IMAGE_REVISION` hochzählen).
3. **Erkennung:** Die Suche nach `playwright.config.*` ist bewusst einfach; in ungewöhnlichen Repos fehlt der Hinweis oder erscheint grundlos.
4. **`quine doctor`** prüft weiterhin nur `claude --version`; ein altes Image ohne Chromium meldet er nicht, das Plugin baut es aber beim nächsten Start neu.
