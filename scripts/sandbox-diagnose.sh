#!/bin/sh
# Misst in der Sandbox die bekannten Unterschiede zur CI (aufgerufen von scripts/sandbox-suite.sh, läuft im Container).
# Jede Zeile: "<Prüfung>: <Ergebnis>". Beendet sich immer mit 0; die Auswertung steht im Bericht.
cd /workspace 2>/dev/null || true

line() { printf '%s: %s\n' "$1" "$2"; }

# noexec: Mount-Optionen und echter Versuch, ein Programm auszuführen
for dir in /tmp "${HOME:-/home/agent}"; do
  opts="$(awk -v d="$dir" '$2==d {print $4}' /proc/mounts | tail -n 1)"
  line "mount $dir" "${opts:-kein eigener Mount}"
  f="$dir/.quine-exec-probe.$$"
  if printf '#!/bin/sh\nexit 0\n' > "$f" 2>/dev/null && chmod +x "$f" 2>/dev/null; then
    if "$f" 2>/dev/null; then line "ausführbar in $dir" "ja"; else line "ausführbar in $dir" "NEIN (noexec?)"; fi
  else
    line "ausführbar in $dir" "NEIN (nicht beschreibbar)"
  fi
  rm -f "$f" 2>/dev/null
done

line "df /tmp" "$(df -h /tmp 2>/dev/null | awk 'NR==2 {print $2" gesamt, "$4" frei"}')"
line "df HOME" "$(df -h "${HOME:-/home/agent}" 2>/dev/null | awk 'NR==2 {print $2" gesamt, "$4" frei"}')"
line "df /dev/shm" "$(df -h /dev/shm 2>/dev/null | awk 'NR==2 {print $2" gesamt"}')"
line "pids.max" "$(cat /sys/fs/cgroup/pids.max 2>/dev/null || echo unbekannt)"
line "cpu.max" "$(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo unbekannt)"
line "memory.max" "$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo unbekannt)"
line "nproc" "$(nproc 2>/dev/null || echo unbekannt)"
# ulimit -u fehlt in POSIX sh, ist aber in dash/busybox des Images vorhanden; ein Fehlschlag wird mit "unbekannt" abgefangen.
# shellcheck disable=SC3045
line "ulimit -u" "$(ulimit -u 2>/dev/null || echo unbekannt)"
line "TZ" "${TZ:-nicht gesetzt}"
line "LANG" "${LANG:-nicht gesetzt}"
line "LC_ALL" "${LC_ALL:-nicht gesetzt}"
line "Benutzer" "$(id 2>/dev/null)"
line "Besitzer /workspace" "$(stat -c '%u:%g' /workspace 2>/dev/null)"

for target in "${HOME:-/home/agent}/.cache" /root /usr/local/quine-probe /etc/quine-probe; do
  if mkdir -p "$target" 2>/dev/null; then line "Schreiben nach $target" "ja"; rmdir "$target" 2>/dev/null; else line "Schreiben nach $target" "nein"; fi
done

for tool in git python3 python docker curl bash make node pnpm playwright; do
  if command -v "$tool" >/dev/null 2>&1; then line "Werkzeug $tool" "vorhanden"; else line "Werkzeug $tool" "FEHLT"; fi
done

# Netz nur über die Allowlist: erlaubter Host über den Proxy, anderer Host muss scheitern (Zeitlimit 15 s je Versuch)
if [ -n "${HTTPS_PROXY:-}" ]; then
  code="$(curl -s -o /dev/null -m 15 -w '%{http_code}' https://registry.npmjs.org/ 2>/dev/null || true)"
  line "Netz erlaubter Host (registry.npmjs.org)" "HTTP ${code:-000}"
  code="$(curl -s -o /dev/null -m 15 -w '%{http_code}' https://example.com/ 2>/dev/null || true)"
  line "Netz nicht erlaubter Host (example.com)" "HTTP ${code:-000} (erwartet: 000 oder 403)"
  code="$(env -u HTTPS_PROXY -u https_proxy curl -s -o /dev/null -m 10 -w '%{http_code}' https://registry.npmjs.org/ 2>/dev/null || true)"
  line "Netz am Proxy vorbei" "HTTP ${code:-000} (erwartet: 000)"
else
  line "Netz" "kein Proxy konfiguriert"
fi

# Chromium (nur ab Image-Stand 2: Playwright vorhanden)
if command -v playwright >/dev/null 2>&1 && [ -f /opt/quine/selftest.sh ]; then
  if out="$(sh /opt/quine/selftest.sh 2>&1)"; then line "Chromium (selftest.sh)" "ok: $(printf '%s' "$out" | tail -n 1)"; else line "Chromium (selftest.sh)" "FEHLER: $(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"; fi
else
  line "Chromium (selftest.sh)" "übersprungen (Image-Stand < 2)"
fi
exit 0
