#!/usr/bin/env bash
# Lässt die komplette Test-Suite in der Sandbox laufen, mit denselben Docker-Optionen wie DockerSandboxProvider.create
# (plugins/sandbox-docker/src/docker-args.ts; der Plan kommt aus dist/suite-plan.js, hier steht keine Kopie der Optionen).
#
#   pnpm --filter @quine/plugin-sandbox-docker build && pnpm --filter @quine/plugin-sandbox-docker image:build   # einmalig
#   scripts/sandbox-suite.sh
#
# Ausgabe: data/sandbox-suite/<id>.log (Diagnose, Ausgabe jedes Schritts) und <id>.summary.md (Exit-Codes, rote Tests).
# Exit-Code: 0 nur, wenn alle Schritte grün waren. Umgebung: QUINE_SUITE_IMAGE, QUINE_SUITE_ALLOW (Komma, Standard registry.npmjs.org),
# QUINE_SUITE_MEMORY, QUINE_SUITE_CPUS, QUINE_SUITE_PIDS, QUINE_SUITE_STEP_TIMEOUT_MS, QUINE_SUITE_KEEP=1 (nichts aufräumen).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
plan_js="$root/plugins/sandbox-docker/dist/suite-plan.js"
names_js="$root/plugins/sandbox-docker/dist/names.js"
image="${QUINE_SUITE_IMAGE:-quine-sandbox:latest}"

die() { echo "FEHLER: $*" >&2; exit 2; }

command -v docker >/dev/null 2>&1 || die "docker nicht gefunden. Das Skript braucht einen Docker-Dienst (wie der Worker)."
command -v node >/dev/null 2>&1 || die "node nicht gefunden."
command -v git >/dev/null 2>&1 || die "git nicht gefunden."
docker version --format '{{.Server.Version}}' >/dev/null 2>&1 || die "Docker-Dienst nicht erreichbar."
[[ -f "$plan_js" && -f "$names_js" ]] || die "Plugin nicht gebaut. Zuerst: pnpm --filter @quine/plugin-sandbox-docker build"
docker image inspect "$image" >/dev/null 2>&1 || die "Image $image fehlt. Zuerst: pnpm --filter @quine/plugin-sandbox-docker image:build"

id="$(node --input-type=module -e "import('$names_js').then((m) => console.log(m.uuidv7()))")"
out="$root/data/sandbox-suite"
work="$out/$id"
log="$out/$id.log"
summary="$out/$id.summary.md"
mkdir -p "$work"
: > "$log"
export QUINE_SUITE_IMAGE="$image"
export QUINE_SUITE_HOST_CPUS="${QUINE_SUITE_HOST_CPUS:-$(docker info --format '{{.NCPU}}' 2>/dev/null || true)}"

# Argumente eines Plan-Abschnitts lesen (NUL-getrennt; das erste Feld ist der Name)
plan() { node "$plan_js" "$work" "$id" "$@"; }
read_args() { mapfile -d '' -t ARGS < <(plan "$@"); }

# shellcheck disable=SC2329  # cleanup wird nur über den trap EXIT aufgerufen
cleanup() {
  local rc=$?
  if [[ "${QUINE_SUITE_KEEP:-}" == "1" ]]; then echo "Nicht aufgeräumt (QUINE_SUITE_KEEP=1): Sandbox $id, Ordner $work" >&2; return "$rc"; fi
  set +e
  local n i
  n="$(plan teardown)"
  for ((i = 0; i < n; i++)); do read_args "teardown:$i"; docker "${ARGS[@]:1}" >/dev/null 2>&1; done
  # Ordner im Container leeren (Dateien gehören dem Benutzer der Sandbox), dann auf dem Host entfernen
  mapfile -d '' -t ARGS < <(plan cleanupFolder); docker "${ARGS[@]}" >/dev/null 2>&1
  rm -rf "$work"
  return "$rc"
}
trap cleanup EXIT

echo "Sandbox-Suite $id (Image $image)"
echo "Arbeitskopie nach $work (eigener Git-Klon, darüber der Arbeitsstand; ohne node_modules) …"
# git clone --local --no-hardlinks: eigener Git-Stand ohne gemeinsame Objekte mit dem Host (leerer Zielordner genügt)
git clone --quiet --local --no-hardlinks "$root" "$work" >>"$log" 2>&1 || die "git clone fehlgeschlagen (siehe $log)"
# Arbeitsstand (geänderte und ungetrackte, nicht ignorierte Dateien) darüberlegen
(cd "$root" && git ls-files -z --cached --others --exclude-standard | tar --null -T - --ignore-failed-read -cf - 2>/dev/null) | tar -xf - -C "$work"

# Anlegen wie DockerSandboxProvider.create: Netze, Proxy (bereit abwarten), Container
n="$(plan setup)"
for ((i = 0; i < n; i++)); do
  read_args "setup:$i"
  name="${ARGS[0]}"
  echo "→ $name"
  if [[ "$name" == *"bereit?"* ]]; then
    ok=0
    for _ in $(seq 1 30); do
      if docker "${ARGS[@]:1}" >/dev/null 2>&1; then ok=1; break; fi
      sleep 0.3
    done
    [[ $ok == 1 ]] || die "Egress-Proxy wird nicht bereit"
  else
    docker "${ARGS[@]:1}" >>"$log" 2>&1 || die "$name fehlgeschlagen (siehe $log)"
  fi
done

sandbox_exec() { mapfile -d '' -t EXEC < <(plan exec "$@"); docker "${EXEC[@]}"; }

{
  echo "== Diagnose =="
  sandbox_exec sh scripts/sandbox-diagnose.sh || echo "Diagnose nicht ausführbar (Exit $?)"
  echo
} 2>&1 | tee -a "$log"

# Die Schritte einzeln; ein roter Schritt hält die folgenden nicht auf.
declare -a results=()
n="$(plan steps)"
for ((i = 0; i < n; i++)); do
  read_args "steps:$i"
  name="${ARGS[0]}"
  echo "== Schritt $name ==" | tee -a "$log"
  start=$SECONDS
  set +e
  docker "${ARGS[@]:1}" 2>&1 | tee -a "$log"
  code=${PIPESTATUS[0]}
  set -e
  results+=("$name|$code|$((SECONDS - start))")
  echo "== $name: Exit $code ==" | tee -a "$log"
done

{
  echo "# Sandbox-Suite $id"
  echo
  echo "| Schritt | Exit | Sekunden |"
  echo "|---|---|---|"
  for r in "${results[@]}"; do IFS='|' read -r s c t <<<"$r"; echo "| $s | $c | $t |"; done
  echo
  echo "## Rote Tests und Prüfungen (Auszug aus dem Log)"
  echo
  # vitest: " FAIL  <Datei> > <Test>"; tsc: "error TS"; Zeitlimits: "timed out"
  grep -E '(^| )FAIL |error TS|Test timed out|ENOSPC|EACCES|EPERM|EROFS|EAGAIN|spawn .* ENOENT' "$log" | sed 's/\x1b\[[0-9;]*m//g' | sort -u | head -n 200 || true
} >"$summary"

echo
echo "Log: $log"
echo "Zusammenfassung: $summary"
failed=0
for r in "${results[@]}"; do IFS='|' read -r _ c _ <<<"$r"; [[ "$c" == 0 ]] || failed=1; done
exit $failed
