#!/usr/bin/env bash
# =============================================================================
#  🧪 Feuerwehr-Kataster – Mock-Harness
#  Testet install.sh End-to-End gegen eine gemockte Proxmox-Umgebung:
#   - `unshare -rm` mappt den Harness-User auf root (EUID-Prüfung des Scripts)
#   - pct/qm/pvesh/pveam/pvesm/curl/dpkg/ip/whiptail sind Mocks
#   - Getestet: --help, kompletter Installationslauf (non-interactive),
#     $0-Fallback/`--`-Argumente, VM-ID-Kollision, Auto-ID-Sprung,
#     Storage-Reserve/Ablehnung, --skip-tiles, --update/--status/--uninstall,
#     ERR-Trap, Passwortregeln, Template-Arch-Filter, .env-Escaping.
#  Usage: bash harness/run.sh
# =============================================================================
set -u
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(dirname "$HERE")
SCRIPT="$ROOT/install.sh"
[ -f "$SCRIPT" ] || { echo "✘ Installer nicht gefunden: $SCRIPT"; exit 1; }
command -v unshare >/dev/null 2>&1 || { echo "✘ unshare fehlt (util-linux)"; exit 1; }

MK=$(mktemp -d /tmp/fk-harness.XXXXXX)
KEEP="${HARNESS_KEEP:-0}"
cleanup() {
  if [ "$KEEP" = "1" ]; then echo "(Behalten: $MK)"; else rm -rf "$MK"; fi
}
trap cleanup EXIT

HS="$MK/state"
BIN="$MK/bin"
mkdir -p "$HS" "$BIN" "$MK/cases"

CT_IP="10.120.9.77"
PASSED=0; FAILED=0; CUR_NAME=""; CUR_DIR=""; N=0

pass() { PASSED=$((PASSED + 1)); echo "  ✔ $CUR_NAME – $1"; }
fail() { FAILED=$((FAILED + 1)); echo "  ✘ $CUR_NAME – $1"; [ -n "${2:-}" ] && echo "      ↳ $2"; }

t() { N=$((N + 1)); CUR_NAME="$1"; CUR_DIR="$MK/cases/case$(printf %02d "$N")"; mkdir -p "$CUR_DIR"; reset_state; }
assert_exit() {
  local want="$1" got="$2"
  if [ "$got" = "$want" ]; then pass "exit=$got (erwartet $want)"; else fail "exit=$got, erwartet $want"; fi
}
assert_out() {
  if grep -qF -- "$1" "$CUR_DIR/out.log" 2>/dev/null; then pass "Ausgabe enthält: $1"; else fail "Ausgabe enthält NICHT: $1"; fi
}
assert_no_out() {
  if grep -qF -- "$1" "$CUR_DIR/out.log" 2>/dev/null; then fail "Ausgabe enthält (sollte nicht): $1"; else pass "Ausgabe enthält nicht: $1"; fi
}
assert_calls() {
  local want="$1" needle="$2" got
  got=$(grep -cF -- "$needle" "$HS/calls.log" 2>/dev/null || true)
  if [ "$got" -ge "$want" ]; then pass "Calls ≥$want: $needle (ist $got)"; else fail "Calls <$want: $needle (ist $got)"; fi
}
assert_no_calls() {
  local needle="$1" got
  got=$(grep -cF -- "$needle" "$HS/calls.log" 2>/dev/null || true)
  if [ "$got" -eq 0 ]; then pass "keine Calls: $needle"; else fail "Calls (sollten nicht): $needle ($got)"; fi
}
assert_file_contains() {
  if [ -f "$1" ] && grep -qF -- "$2" "$1"; then pass "$(basename "$1") enthält: $2"; else fail "$(basename "$1") enthält NICHT: $2"; fi
}
assert_file_not_contains() {
  if [ -f "$1" ] && grep -qF -- "$2" "$1"; then fail "$(basename "$1") enthält (sollte nicht): $2"; else pass "$(basename "$1") enthält nicht: $2"; fi
}

reset_state() {
  rm -rf "${HS:?}"/* "${CUR_DIR:?}"/*
  mkdir -p "$HS"
  : > "$HS/calls.log"
  : > "$HS/env_captured"
  : > "$HS/pct_create_args"
  : > "$HS/tiles_seen"
  : > "$HS/update_seen"
  : > "$HS/pveam_list"
  echo "150" > "$HS/nextid"
  echo "$CT_IP" > "$HS/ct_ip"
  cat > "$HS/pvesm_status" <<'EOF'
Name                    Type     Status           Total (KiB)      Used (KiB) Available (KiB)        %
local                   dir      active            71126168        40546416        26921000   57.01%
local-lvm               lvmthin  active           165195776       132206179        32989596   80.03%
EOF
  cat > "$HS/pveam_available" <<'EOF'
system    debian-13-standard_13.1-2_arm64.tar.zst
system    debian-13-standard_13.1-2_amd64.tar.zst
EOF
  cat > "$HS/pveversion" <<'EOF'
pve-manager/9.1.1/42db4a6cf33dac83 (running kernel: 6.8.0)
EOF
}

# --- Mocks bauen ---
cat > "$BIN/pveversion" <<'EOF'
#!/bin/bash
cat "$HARNESS_STATE/pveversion"
EOF
cat > "$BIN/pvesh" <<'EOF'
#!/bin/bash
S="$HARNESS_STATE"
echo "pvesh $*" >> "$S/calls.log"
if [ "${1:-}" = "get" ] && [ "${2:-}" = "/cluster/nextid" ]; then cat "$S/nextid"; exit 0; fi
exit 0
EOF
cat > "$BIN/qm" <<'EOF'
#!/bin/bash
S="$HARNESS_STATE"
echo "qm $*" >> "$S/calls.log"
if [ "${1:-}" = "status" ]; then grep -qx "${2:-}" "$S/qm_ids" 2>/dev/null && { echo "status: stopped"; exit 0; }; exit 1; fi
exit 0
EOF
cat > "$BIN/pct" <<'EOF'
#!/bin/bash
S="$HARNESS_STATE"
echo "pct $*" >> "$S/calls.log"
cmd="${1:-}"; shift || true
case "$cmd" in
  list)
    echo "VMID       Status     Lock         Name"
    for f in "$S"/ct_*.hostname; do
      [ -f "$f" ] || continue
      id=$(basename "$f" .hostname | sed 's/^ct_//')
      [ -f "$S/ct_$id.destroyed" ] && continue
      hn=$(cat "$f")
      st=$(cat "$S/ct_$id.status" 2>/dev/null || echo stopped)
      echo "$id        $st                 $hn"
    done
    exit 0 ;;
  status)
    id="${1:-}"
    [ -f "$S/ct_$id.hostname" ] || exit 1
    echo "status: $(cat "$S/ct_$id.status" 2>/dev/null || echo stopped)"
    exit 0 ;;
  create)
    id="${1:-}"; shift || true
    { echo "ID=$id"; echo "ARGS=$*"; } >> "$S/pct_create_args"
    if [ -f "$S/fail_create" ]; then echo "create failed (mock)" >&2; exit 1; fi
    if [ -f "$S/ct_$id.hostname" ] || grep -qx "$id" "$S/qm_ids" 2>/dev/null; then
      echo "ID $id already in use" >&2; exit 1
    fi
    hn=""
    prev=""
    for a in "$@"; do
      if [ "$prev" = "--hostname" ]; then hn="$a"; fi
      prev="$a"
    done
    echo "${hn:-ct$id}" > "$S/ct_$id.hostname"
    echo "stopped" > "$S/ct_$id.status"
    shift 0
    echo "created $id" ;;
  start)
    id="${1:-}"; echo "running" > "$S/ct_$id.status"; echo "started $id" ;;
  stop)
    id="${1:-}"; echo "stopped" > "$S/ct_$id.status" ;;
  destroy)
    id="${1:-}"; rm -f "$S/ct_$id.hostname" "$S/ct_$id.status" "$S/ct_$id.config"
    echo "destroyed $id" ;;
  config)
    id="${1:-}"
    [ -f "$S/ct_$id.hostname" ] || exit 1
    echo "hostname: $(cat "$S/ct_$id.hostname")"
    echo "onboot: 1"
    echo "rootfs: $(cat "$S/ct_$id.rootfs" 2>/dev/null || echo local:16)"
    exit 0 ;;
  push)
    # push ID FILE DEST
    if [ -f "${2:-}" ]; then cp "${2:-}" "$S/env_captured"; fi
    echo "pushed ${4:-}" ;;
  exec)
    id="${1:-}"; shift || true
    [ "${1:-}" = "--" ] && shift
    line="$*"
    if [[ "$line" == "hostname -I" ]]; then echo "$(cat "$S/ct_ip") "; exit 0; fi
    if [[ "$line" == *"setup-tiles.sh"* ]]; then echo "$line" >> "$S/tiles_seen"; exit 0; fi
    if [[ "$line" == *"update.sh"* ]]; then echo "$line" >> "$S/update_seen"; exit 0; fi
    if [[ "$line" == *"curl -kfsS https://127.0.0.1/api/health"* ]]; then exit 0; fi
    exit 0 ;;
  set) exit 0 ;;
  *) exit 0 ;;
esac
EOF
cat > "$BIN/pveam" <<'EOF'
#!/bin/bash
S="$HARNESS_STATE"
echo "pveam $*" >> "$S/calls.log"
case "${1:-}" in
  update) exit 0 ;;
  available) cat "$S/pveam_available"; exit 0 ;;
  list) cat "$S/pveam_list"; exit 0 ;;
  download)
    tpl="${3:-}"
    echo "vztmpl/$tpl" >> "$S/pveam_list"
    exit 0 ;;
  *) exit 0 ;;
esac
EOF
cat > "$BIN/pvesm" <<'EOF'
#!/bin/bash
S="$HARNESS_STATE"
echo "pvesm $*" >> "$S/calls.log"
case "${1:-}" in
  status) cat "$S/pvesm_status"; exit 0 ;;
  list) cat "$S/pvesm_list" 2>/dev/null || true; exit 0 ;;
  path) exit 1 ;;
  *) exit 0 ;;
esac
EOF
cat > "$BIN/curl" <<'EOF'
#!/bin/bash
for a in "$@"; do
  case "$a" in
    *nominatim.openstreetmap.org*) echo '[{"lat":"53.0793","lon":"8.8017"}]'; exit 0 ;;
  esac
done
exit 0
EOF
cat > "$BIN/dpkg" <<'EOF'
#!/bin/bash
if [ "${1:-}" = "--print-architecture" ]; then echo amd64; exit 0; fi
exit 0
EOF
cat > "$BIN/ip" <<'EOF'
#!/bin/bash
if [ "${1:-}" = "link" ] && [ "${2:-}" = "show" ]; then exit 0; fi
exit 0
EOF
cat > "$BIN/whiptail" <<'EOF'
#!/bin/bash
echo "whiptail $*" >> "$HARNESS_STATE/calls.log"
echo "whiptail unerwartet aufgerufen" >&2
exit 1
EOF
chmod +x "$BIN"/*

# Installer in gemockter Umgebung ausführen
run_install() {
  unshare -rm env -i \
    PATH="$BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    HOME="$HOME" TERM=dumb \
    HARNESS_STATE="$HS" \
    FEUERWEHR_KATASTER_NO_LOG=1 \
    /bin/bash "$SCRIPT" "$@"
}
# Wie run_install, aber via `bash -c "$(cat install.sh)"` (README-One-Liner-Form)
run_oneliner() {
  local content
  content=$(cat "$SCRIPT")
  unshare -rm env -i \
    PATH="$BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    HOME="$HOME" TERM=dumb \
    HARNESS_STATE="$HS" \
    FEUERWEHR_KATASTER_NO_LOG=1 \
    /bin/bash -c "$content" "$@"
}

run_log() { # run_log <fn> <args...> ; Ausgabe -> $CUR_DIR/out.log, Rückgabe = exit
  local out
  out=$("$@" 2>&1); local rc=$?
  printf '%s\n' "$out" > "$CUR_DIR/out.log"
  return "$rc"
}

seed_ct() { # seed_ct <id> – legt einen bestehenden Container im Mock an
  echo "feuerwehr-kataster" > "$HS/ct_$1.hostname"
  echo "running" > "$HS/ct_$1.status"
  echo "local:16" > "$HS/ct_$1.rootfs"
}

BASE_ARGS=(--non-interactive --wehrname "Feuerwehr M\$stadt" --bundesland bremen
  --standort "Musterstraße 1, 28195 Bremen" --radius 5 --disk 16 --password "Testpasswort123")

# =============================================================================
echo "▶ Feuerwehr-Kataster Mock-Harness"

# 0) Inner-Script-Syntax (Docker-Block in install.sh)
t "Inner-Script (Docker-Installation) Syntax"
awk '/^# shellcheck disable=SC2016$/{flag=1;next} flag && /^pct exec "\$CTID" -- bash -c '\''$/{inblk=1;next} inblk && /^'\'' \|\| fail "Docker-Installation/{exit} inblk{print}' "$SCRIPT" > "$CUR_DIR/inner.sh"
if [ -s "$CUR_DIR/inner.sh" ] && /bin/bash -n "$CUR_DIR/inner.sh"; then pass "Inner-Script parst (bash -n)"; else fail "Inner-Script fehlt oder Syntaxfehler"; fi

# 1) --help
t "--help"
run_log run_install --help; rc=$?
assert_exit 0 "$rc"
assert_out "Aufruf:"
assert_out "--non-interactive"
assert_no_calls "pct create"

# 2) Kompletter Installationslauf (non-interactive)
t "Komplettinstallation (non-interactive)"
run_log run_install "${BASE_ARGS[@]}" --id 150; rc=$?
assert_exit 0 "$rc"
assert_out "wurde installiert"
assert_out "https://$CT_IP"
assert_out "Admin-Passwort:     Testpasswort123"
assert_calls 1 "pct create 150"
assert_file_contains "$HS/pct_create_args" "local:16"
assert_file_contains "$HS/pct_create_args" "debian-13-standard_13.1-2_amd64.tar.zst"
assert_file_contains "$HS/pct_create_args" "hostname feuerwehr-kataster"
assert_file_contains "$HS/pct_create_args" "unprivileged 1"
assert_file_contains "$HS/pct_create_args" "onboot 1"
assert_file_contains "$HS/pct_create_args" "description"
assert_file_contains "$HS/env_captured" "ADMIN_PASSWORD=Testpasswort123"
assert_file_contains "$HS/env_captured" "WEHRNAME=Feuerwehr M\$\$stadt"
assert_file_contains "$HS/env_captured" "WEHR_LAT=53.0793"
assert_file_contains "$HS/env_captured" "WEHR_LNG=8.8017"
assert_file_contains "$HS/env_captured" "WEHR_VIEW_RADIUS=5"
assert_calls 1 "setup-tiles.sh bremen"
assert_out "Update:            pct exec 150 -- bash /opt/feuerwehr-kataster/update.sh"

# 3) VM-ID-Kollision (qm)
t "ID-Kollision mit VM (qm)"
echo 150 > "$HS/qm_ids"
run_log run_install "${BASE_ARGS[@]}" --id 150; rc=$?
[ "$rc" -ne 0 ] && pass "exit=$rc (≠0)" || fail "exit=0, erwartet Fehler"
assert_out "bereits vergeben"
assert_no_calls "pct create"

# 4) Auto-ID überspringt VM-ID
t "Auto-ID überspringt von VM belegte ID"
echo 150 > "$HS/qm_ids"
echo 150 > "$HS/nextid"
run_log run_install "${BASE_ARGS[@]}"; rc=$?
assert_exit 0 "$rc"
assert_calls 1 "pct create 151"

# 5) Storage-Reserve (local-lvm zu voll)
t "Storage-Reserve verhindert Überbelegung (local-lvm)"
run_log run_install "${BASE_ARGS[@]}" --id 150 --storage local-lvm; rc=$?
[ "$rc" -ne 0 ] && pass "exit=$rc (≠0)" || fail "exit=0, erwartet Fehler"
assert_out "nicht genug Platz"
assert_no_calls "pct create"

# 6) Kein Storage mit genug Platz (32 GB auf voller Platte)
t "Kein Storage mit genug Platz (32 GB)"
run_log run_install --non-interactive --wehrname "W" --skip-tiles --disk 32 --id 150 --password "Testpasswort123"; rc=$?
[ "$rc" -ne 0 ] && pass "exit=$rc (≠0)" || fail "exit=0, erwartet Fehler"
assert_out "Kein Storage hat genug Platz"
assert_no_calls "pct create"

# 7) --skip-tiles
t "--skip-tiles überspringt Kartenmaterial"
run_log run_install "${BASE_ARGS[@]}" --id 150 --skip-tiles; rc=$?
assert_exit 0 "$rc"
assert_no_calls "setup-tiles.sh"
assert_out "Kartenmaterial:     übersprungen"

# 8) Passwort zu kurz
t "Passwortregel (mind. 12 Zeichen)"
run_log run_install "${BASE_ARGS[@]}" --id 150 --password "kurz"; rc=$?
[ "$rc" -ne 0 ] && pass "exit=$rc (≠0)" || fail "exit=0, erwartet Fehler"
assert_out "12–200 Zeichen"
assert_no_calls "pct create"

# 9) create-Fehler -> ERR-Trap mit Phase/Zeile/Log
t "pct create Fehler -> ERR-Trap"
touch "$HS/fail_create"
run_log run_install "${BASE_ARGS[@]}" --id 150; rc=$?
[ "$rc" -ne 0 ] && pass "exit=$rc (≠0)" || fail "exit=0, erwartet Fehler"
assert_out "Fehler:"
assert_out "Phase: Container anlegen"
assert_out "Logdatei:"

# 10) $0-Fallback (`bash -c "…" --id 150`)
t "One-Liner-Form: \$0=--id"
run_log run_oneliner --id 150 "${BASE_ARGS[@]}"; rc=$?
assert_exit 0 "$rc"
assert_calls 1 "pct create 150"

# 11) führendes `--` (`bash -c "…" -- --id 150`)
t "One-Liner-Form: führendes --"
run_log run_oneliner -- --id 150 "${BASE_ARGS[@]}"; rc=$?
assert_exit 0 "$rc"
assert_calls 1 "pct create 150"

# 12) --update per Hostname (ohne --id)
t "--update findet Container über Hostname"
run_log run_install "${BASE_ARGS[@]}" --id 150 --skip-tiles; rc=$?
assert_exit 0 "$rc"
run_log run_install --update; rc=$?
assert_exit 0 "$rc"
assert_file_contains "$HS/update_seen" "update.sh"
assert_out "Update abgeschlossen"

# 13) --status
t "--status"
seed_ct 150
run_log run_install --status --id 150; rc=$?
assert_exit 0 "$rc"
assert_out "Healthcheck:    OK"
assert_out "Adresse:        https://$CT_IP"

# 14) --uninstall ohne --yes (non-interactive) -> Fehler
t "--uninstall ohne --yes"
seed_ct 150
run_log run_install --uninstall --id 150 --non-interactive; rc=$?
[ "$rc" -ne 0 ] && pass "exit=$rc (≠0)" || fail "exit=0, erwartet Fehler"
assert_out "--yes erforderlich"

# 15) --uninstall mit --yes
t "--uninstall --yes"
seed_ct 150
run_log run_install --uninstall --id 150 --yes; rc=$?
assert_exit 0 "$rc"
assert_calls 1 "pct destroy 150"
assert_no_out "wurde installiert"

echo ""
echo "Ergebnis: $PASSED bestanden, $FAILED fehlgeschlagen"
[ "$FAILED" -eq 0 ]
