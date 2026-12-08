# Schriften

Selbst gehostet, eingebunden mit `next/font/local` in `../fonts.ts` (CSS-Variablen `--font-inter`, `--font-jetbrains-mono`, in `globals.css`
als `--font-sans`/`--font-mono`). Kein `next/font/google`, kein Laden von Google beim Build oder zur Laufzeit.

| Datei | Schrift | Herkunft | Lizenz |
|---|---|---|---|
| `inter-latin-wght.woff2` | Inter, Variable-Font (Gewicht 100–900), Teilmenge latin | npm `@fontsource-variable/inter` 5.3.1, `files/inter-latin-wght-normal.woff2` | SIL OFL 1.1, `Inter-OFL.txt` |
| `jetbrains-mono-latin-wght.woff2` | JetBrains Mono, Variable-Font (Gewicht 100–800), Teilmenge latin | npm `@fontsource-variable/jetbrains-mono` 5.3.1, `files/jetbrains-mono-latin-wght-normal.woff2` | SIL OFL 1.1, `JetBrainsMono-OFL.txt` |

Die Teilmenge „latin“ (U+0000–00FF und einige Zeichen darüber) enthält Umlaute und ß. Fehlende Zeichen fallen auf die Systemschrift zurück.
Aktualisieren: neue Version per `npm pack` holen, die beiden Dateien und Lizenzen ersetzen, Version hier nachtragen.
