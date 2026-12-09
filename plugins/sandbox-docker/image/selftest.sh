#!/bin/sh
# Selbsttest des Sandbox-Images: Playwright-Version und Chromium (headless, ohne Netz).
#   docker run --rm quine-sandbox sh /opt/quine/selftest.sh
# Exit ≠ 0 bei Fehler. Gibt die Image-Größe nicht aus (macht die CI mit `docker image inspect`).
set -eu

expected="${PLAYWRIGHT_VERSION:-}"
version="$(playwright --version | sed -n 's/.*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)"
echo "playwright ${version}"
if [ -z "$version" ]; then echo "FEHLER: playwright --version liefert keine Version" >&2; exit 1; fi
# PLAYWRIGHT_VERSION ist im Image als Umgebungsvariable gesetzt (aus dem Build-Argument)
if [ -n "$expected" ] && [ "$version" != "$expected" ]; then
  echo "FEHLER: Playwright $version, erwartet $expected" >&2
  exit 1
fi

# Minimal-Seite per data:-URL (kein Netz); das Skript liegt im Image-Pfad der globalen Module.
NODE_PATH="$(npm root -g)" node -e '
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto("data:text/html,<title>quine-selftest</title><p>ok</p>");
    const title = await page.title();
    if (title !== "quine-selftest") throw new Error("Titel: " + title);
    console.log("chromium " + browser.version() + " ok");
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error("FEHLER: " + (e && e.message || e)); process.exit(1); });
'
