# Skill-Sammlung (0036 D): offene Punkte

Stand: Umsetzung von Entscheidung 0036, Baustein D (Abschnitt 3 b). Alles unten ist offen oder eine Abweichung vom Plan.

## 1. SDK-Vorschlag: `AgentTask.skills.source`

Das SDK trägt nur Namen und Modus. Die Sammlung kommt über eine zweite Git-Referenz im Klon (`refs/quine/skills-collection`, Baum `<name>/…`), die der Worker vor jedem Lauf setzt und das Plugin liest (Absprache wie bei `SKILLS_REF`, Konstanten in beiden Paketen gespiegelt). Das Plugin entscheidet je Name allein: Steht er in der Sammlungs-Referenz, gilt sie (der Worker legt dort nur ab, was er gewählt hat), sonst das Repo.
**Vorschlag:** `AgentTask.skills.sources?: Record<string, "repo" | "quine">` und `skills.refs?: { repo?: string; quine?: string }`. Dann entfiele die Absprache über feste Referenznamen und die Quelle wäre je Skill ausdrücklich. `packages/plugin-sdk/src/index.ts` wurde nicht geändert.

## 2. Zip-Bibliothek: eigener Minimal-Leser statt `fflate`

Im Sandbox-Image gibt es kein Netz; `fflate` ließ sich nicht installieren. Gewählt ist `apps/server/src/skill-zip.ts` (nur `node:zlib`, keine neue Abhängigkeit). Er liest nur Methode 0 (gespeichert) und 8 (deflate), lehnt Verschlüsselung, Zip64 und mehrere Platten ab, prüft die Summe der entpackten Größen vor dem Entpacken und begrenzt `inflateRawSync` auf die angegebene Größe. Er ist klein, hat aber weniger Praxis als eine verbreitete Bibliothek. **Frage:** Soll er durch `fflate` ersetzt werden (dann Begründung für die neue Abhängigkeit im PR)?

## 3. Git-URL-Regeln

Nur `https://` auf Port 443; keine Zugangsdaten, Query oder Fragment; keine Hosts `localhost`, `*.local`, `*.internal`, Namen ohne Punkt, keine privaten, Loopback-, Link-Local-, CGNAT-, Multicast- oder reservierten IP-Literale (auch IPv4 in IPv6). **Erledigt (Nachbesserung):** Der Host wird vor dem Fetch aufgelöst (alle Adressen müssen öffentlich sein), die geprüften Adressen werden mit `http.curloptResolve` festgenagelt, Weiterleitungen sind aus; ohne Pinning (git < 2.37) wird die Git-Quelle abgewiesen. `git fetch --depth 1` ohne Checkout, ohne Hooks, Submodule und LFS, Zeitgrenze 60 s, gelesen werden nur Blobs bis insgesamt 5 MB. **Grenzen:** Die Größe des Fetch selbst ist nicht begrenzt (nur die Zeit). Steht zwischen Server und Internet ein Proxy oder eine Allowlist für ausgehende Anfragen, prüft Quine die Adresse trotzdem selbst, der Proxy sieht aber die festgenagelte Adresse nicht; in dem Fall ist die Prüfung des Proxys maßgeblich. Das Pinning wurde mit git 2.39 geprüft; im Produktionsimage `git --version` prüfen. **Frage:** Brauchen wir zusätzlich eine Allowlist der Hosts (z. B. `skills.gitHosts`)? Private Repos (Zugangsdaten) werden nicht unterstützt.

## 4. Export/Import der Sammlung: erledigt

`global.skills` in `transfer/format.ts`, `export.ts` und `import.ts` ist umgesetzt (aktuelle Stände mit Hash, erneute Prüfung und Hash-Vergleich beim Import, Entscheidung je Skill, Auslassen von Skills mit Zugangsdaten beim Export). Offen: Das Exportformat hat ein neues optionales Feld; ältere Quine-Versionen mit strikter Schemaprüfung lehnen Dateien mit Skills eventuell ab.

## 5. Abweichungen vom Plan

- **Upload:** roher Zip-Body (`application/zip`) statt Multipart; Größe und Rate werden vor dem Lesen begrenzt (8 MB, 20 Uploads je Minute und Prozess).
- **Worker-API:** `GET /worker/skills/:name/:stand` liefert JSON (Manifest, Dateien als Base64) statt tar/zip-Strom.
- **Ref im Klon:** Statt `git mktree` wird ein temporärer Index (`update-index --cacheinfo`, `write-tree`) benutzt, weil der `GitRunner` des Workers keine Standardeingabe kennt.
- **`all`:** meint nur die Skills des Repos; Skills der Sammlung müssen mit `quine:<name>` oder dem Namen genannt werden.
- **Vorschau-Token:** nur im Speicher des Servers (nach Neustart ungültig).
- **Aufräumen:** behält die letzten drei Stände je Skill; `prune` läuft nach einem Update. Profile nennen nur Namen, Läufe Name und Stand.
- **E2E:** `apps/web/e2e/skills.spec.ts` deckt den Upload ab; die Git-Quelle verlangt https und wird nur in den Server-Tests gegen ein lokales Repo geprüft (mit `allowLocal` in `GitFetcher`).

## 6. Offen

- `Skill(quine-skills:<name>)` ist weiter nicht mit einem echten Modellaufruf belegt (siehe `inbox/2026-12-10-skills-offene-punkte.md`, Punkt 3); es gilt auch für Skills der Sammlung.
- Die Plugin-Grenzen `LIMITS` (4 MiB je Skill, 1 MiB je Datei) sind strenger als die der Sammlung (5 MB gesamt); ein Skill zwischen 4 und 5 MB wird im Plugin mit Hinweis übersprungen.
