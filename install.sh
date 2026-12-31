#!/usr/bin/env bash
# ============================================================
# Feuerwehr-Kataster – Installer für Proxmox VE
# Wird DIREKT AUF DEM PROXMOX-HOST ausgeführt (nicht im Container):
#
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)"
#
# Optionen: install.sh --help
# Nicht-interaktiv (Automation/Tests):
#   bash install.sh --non-interactive --id 150 --wehrname "Feuerwehr Musterstadt" \
#     --bundesland baden-wuerttemberg --standort "Musterstraße 1, 74821 Musterstadt" \
#     --radius 20 --password '<mind. 12 Zeichen>' --skip-tiles
#
# Gepinnte Version (empfohlen): Tag oder Commit-SHA in URL und
# Umgebungsvariable FEUERWEHR_KATASTER_REF setzen, z. B.:
#   FEUERWEHR_KATASTER_REF=v1.0.0 bash -c "$(curl -fsSL …/v1.0.0/install.sh)"
# ============================================================
set -Eeuo pipefail

APP="Feuerwehr-Kataster"
GH_REPO="https://github.com/HatchetMan111/feuerwehr-kataster"
REPO_REF="${FEUERWEHR_KATASTER_REF:-main}"
LOG_FILE="${FEUERWEHR_KATASTER_LOG:-/tmp/feuerwehr-kataster-install.log}"

CTID=""
ADMIN_PASSWORD=""
ENV_TMP=""
CURRENT_PHASE="Start"
NON_INTERACTIVE=0
ASSUME_YES=0
DEBUG=0
SKIP_TILES=0
MODE="install"
CTID_ARG=""
PASSWORD_ARG="${APP_PASSWORD:-}"
CT_HOSTNAME="${CT_HOSTNAME:-feuerwehr-kataster}"
WEHRNAME_ARG="${WEHRNAME:-}"
STORAGE_ARG="${STORAGE:-}"
BRIDGE_ARG="${BRIDGE:-}"
BUNDESLAND_ARG="${BUNDESLAND:-}"
STANDORT_ARG="${STANDORT:-}"
RADIUS_ARG="${RADIUS:-}"
DISK_GB_ARG="${DISK_GB:-}"

# --- Ausgabe & Fehlerkette ---
msg()  { echo -e "\n\033[1;32m[$APP]\033[0m $1"; }
warn() { echo -e "\n\033[1;33m[$APP] Hinweis:\033[0m $1"; }
fail() {
  echo -e "\n\033[1;31m[$APP] Fehler:\033[0m $1" >&2
  echo "[$APP] Phase: $CURRENT_PHASE – Logdatei: $LOG_FILE" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Feuerwehr-Kataster – Proxmox-VE-Installer (LXC)

Aufruf:
  bash -c "$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)"

Optionen:
  --id <VMID>             Container-ID (Standard: nächste freie ID)
  --hostname <name>       Container-Hostname (Standard: feuerwehr-kataster)
  --wehrname <name>       Name der Feuerwehr (erscheint in der App)
  --storage <name>        Proxmox-Storage (Standard: automatisch nach Platz/Reserve)
  --bridge <name>         Netzwerk-Bridge (Standard: vmbr0)
  --bundesland <slug>     Geofabrik-Slug, z. B. bayern (siehe Menü)
  --standort <adresse>    Adresse/Ort des Gerätehauses (Kartenmittelpunkt)
  --radius <km>           Kartenumkreis in km (Standard: 20, max. 200)
  --disk <gb>             Container-Diskgröße in GB (Standard: 32)
  --password <pw>         Admin-Startpasswort (mind. 12 Zeichen; sonst zufällig)
  --skip-tiles            Kartenmaterial nicht automatisch aufbauen
  --non-interactive       Keine Rückfragen (Werte per Optionen/Umgebung)
  --update                Bestehenden Container aktualisieren (update.sh)
  --status                Status des bestehenden Containers anzeigen
  --uninstall             Bestehenden Container entfernen (destruktiv!)
  --yes                   Bestätigung für --uninstall überspringen
  --debug                 Vollständigen Bash-Trace ausgeben
  --help                  Diese Hilfe

Umgebungsvariablen: CTID, CT_HOSTNAME, WEHRNAME, STORAGE, BRIDGE, BUNDESLAND,
STANDORT, RADIUS, DISK_GB, APP_PASSWORD, FEUERWEHR_KATASTER_REF.

Ohne --id wird der Container über den Hostnamen (Standard: feuerwehr-kataster)
gefunden. --update/--status/--uninstall brauchen ein bestehendes Setup.
EOF
}

if [ "${FEUERWEHR_KATASTER_NO_LOG:-0}" != "1" ]; then
  : > "$LOG_FILE" 2>/dev/null || true
  exec > >(tee -a "$LOG_FILE") 2>&1
fi

# shellcheck disable=SC2317
cleanup() {
  if [ -n "$ENV_TMP" ] && [ -f "$ENV_TMP" ]; then rm -f "$ENV_TMP"; fi
}
# shellcheck disable=SC2317
on_interrupt() {
  echo ""
  echo "[$APP] Abgebrochen."
  if [ -n "$CTID" ] && pct status "$CTID" >/dev/null 2>&1; then
    echo "  Container $CTID wurde ggf. bereits angelegt: 'pct enter $CTID'"
    echo "  Zum Entfernen (falls unvollständig): 'pct stop $CTID; pct destroy $CTID --force'"
  fi
  if [ -n "$ADMIN_PASSWORD" ]; then
    echo "  Admin-Passwort steht in: pct exec ${CTID:-<CTID>} -- grep ADMIN_PASSWORD /opt/feuerwehr-kataster/.env"
  fi
  exit 130
}
# shellcheck disable=SC2317
on_error() {
  local code=$? line=$1 cmd=$2
  echo "" >&2
  echo "[$APP] FEHLER (Exit $code) in Phase '$CURRENT_PHASE', Zeile $line:" >&2
  echo "  Befehl: $cmd" >&2
  if [ -n "$CTID" ]; then echo "  Container-ID: $CTID" >&2; fi
  echo "  Logdatei: ${LOG_FILE}" >&2
  exit "$code"
}
trap cleanup EXIT
trap on_interrupt INT TERM
trap 'on_error "$LINENO" "$BASH_COMMAND"' ERR

# --- Argumente einlesen (inkl. $0-Fallback für `bash -c "…" --id 150`) ---
clean_arg() {
  local v="$1"
  v="${v%\"}"; v="${v#\"}"
  v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

ARGS=()
if [ -n "${0:-}" ] && [[ "$0" == -* ]]; then
  if [ "$0" != "--" ]; then ARGS+=("$0"); fi
fi
ARGS+=("$@")
if [ "${#ARGS[@]}" -gt 0 ]; then set -- "${ARGS[@]}"; else set --; fi

while [ "$#" -gt 0 ]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --non-interactive) NON_INTERACTIVE=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --debug) DEBUG=1; shift ;;
    --skip-tiles) SKIP_TILES=1; shift ;;
    --update) MODE="update"; shift ;;
    --status) MODE="status"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --)
      shift
      # Nach "--" folgende Optionen (z. B. von `bash -c "…" -- --update`) normal weiterparsen
      ;;
    --id=*) CTID_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --hostname=*) CT_HOSTNAME="$(clean_arg "${1#*=}")"; shift ;;
    --wehrname=*) WEHRNAME_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --storage=*) STORAGE_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --bridge=*) BRIDGE_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --bundesland=*) BUNDESLAND_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --standort=*) STANDORT_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --radius=*) RADIUS_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --disk=*) DISK_GB_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --password=*) PASSWORD_ARG="$(clean_arg "${1#*=}")"; shift ;;
    --id) [ "$#" -ge 2 ] || fail "--id braucht einen Wert."; CTID_ARG="$(clean_arg "$2")"; shift 2 ;;
    --hostname) [ "$#" -ge 2 ] || fail "--hostname braucht einen Wert."; CT_HOSTNAME="$(clean_arg "$2")"; shift 2 ;;
    --wehrname) [ "$#" -ge 2 ] || fail "--wehrname braucht einen Wert."; WEHRNAME_ARG="$(clean_arg "$2")"; shift 2 ;;
    --storage) [ "$#" -ge 2 ] || fail "--storage braucht einen Wert."; STORAGE_ARG="$(clean_arg "$2")"; shift 2 ;;
    --bridge) [ "$#" -ge 2 ] || fail "--bridge braucht einen Wert."; BRIDGE_ARG="$(clean_arg "$2")"; shift 2 ;;
    --bundesland) [ "$#" -ge 2 ] || fail "--bundesland braucht einen Wert."; BUNDESLAND_ARG="$(clean_arg "$2")"; shift 2 ;;
    --standort) [ "$#" -ge 2 ] || fail "--standort braucht einen Wert."; STANDORT_ARG="$(clean_arg "$2")"; shift 2 ;;
    --radius) [ "$#" -ge 2 ] || fail "--radius braucht einen Wert."; RADIUS_ARG="$(clean_arg "$2")"; shift 2 ;;
    --disk) [ "$#" -ge 2 ] || fail "--disk braucht einen Wert."; DISK_GB_ARG="$(clean_arg "$2")"; shift 2 ;;
    --password) [ "$#" -ge 2 ] || fail "--password braucht einen Wert."; PASSWORD_ARG="$(clean_arg "$2")"; shift 2 ;;
    *) fail "Unbekannte Option: $1 (siehe --help)" ;;
  esac
done

if [ -n "$CTID_ARG" ]; then CTID="$CTID_ARG"; fi

if [ "$DEBUG" = "1" ]; then
  set -x
fi

if [ "$EUID" -ne 0 ]; then
  fail "Bitte als root auf dem Proxmox-Host ausführen."
fi
if ! command -v pveversion >/dev/null 2>&1; then
  fail "Dieses Skript muss auf einem Proxmox-VE-Host ausgeführt werden (pveversion nicht gefunden)."
fi
if ! [[ "$REPO_REF" =~ ^[A-Za-z0-9._/-]+$ ]]; then
  fail "Ungültige Ref '$REPO_REF'. Erlaubt: Tag/Branch/Commit-SHA (Buchstaben, Ziffern, . _ / -)."
fi

# --- Helfer ---
is_valid_password() {
  local pw="$1"
  [ "${#pw}" -ge 12 ] && [ "${#pw}" -le 200 ] && [[ "$pw" != *$'\n'* ]] && [[ "$pw" != *$'\r'* ]] && [ -n "${pw// /}" ]
}

# Wert für eine .env-Datei, die Docker Compose interpoliert: "$" muss als "$$"
# escaped werden, sonst würde Compose Variablen in Wehrname/Passwort ersetzen.
esc_env() {
  local v="$1"
  v="${v//\$/\$\$}"
  v="${v//$'\r'/ }"
  v="${v//$'\n'/ }"
  printf '%s' "$v"
}

id_in_use() {
  local id="$1"
  pct status "$id" >/dev/null 2>&1 || qm status "$id" >/dev/null 2>&1
}

get_next_id() {
  local nid="" i=0
  nid=$(pvesh get /cluster/nextid 2>/dev/null | head -1 | tr -dc '0-9' || true)
  if ! [[ "$nid" =~ ^[0-9]+$ ]] || [ "$nid" -lt 100 ]; then
    nid=201
  fi
  while [ "$i" -lt 1000 ]; do
    if ! id_in_use "$nid"; then
      echo "$nid"
      return 0
    fi
    nid=$((nid + 1))
    i=$((i + 1))
  done
  return 1
}

valid_bundesland() {
  case "$1" in
    baden-wuerttemberg|bayern|berlin|brandenburg|bremen|hamburg|hessen|\
    mecklenburg-vorpommern|niedersachsen|nordrhein-westfalen|rheinland-pfalz|\
    saarland|sachsen|sachsen-anhalt|schleswig-holstein|thueringen) return 0 ;;
    *) return 1 ;;
  esac
}

storage_info() {
  pvesm status 2>/dev/null | awk -v n="$1" 'NR>1 && $1==n {print $2, $3, $4, $5, $6; exit}' || true
}

# Prüft, ob ein Storage die Disk-Größe plus Reserve aufnehmen kann.
# Thin-Pools (lvmthin/zfspool/btrfs) müssen zusätzlich 25 % Reserve behalten,
# alle Storages mindestens 5 GB. Rückgabe 0/1, Details in STORAGE_ERROR.
STORAGE_ERROR=""
storage_has_room() {
  local name="$1" disk_gb="$2" info type status total avail need reserve quarter allowed
  STORAGE_ERROR=""
  info=$(storage_info "$name")
  if [ -z "$info" ]; then
    STORAGE_ERROR="Storage '$name' nicht in 'pvesm status' gefunden"
    return 1
  fi
  read -r type status total _ avail <<< "$info"
  if [ "$status" != "active" ]; then
    STORAGE_ERROR="Storage '$name' ist nicht aktiv (Status: $status)"
    return 1
  fi
  if ! [[ "$total" =~ ^[0-9]+$ ]] || ! [[ "$avail" =~ ^[0-9]+$ ]]; then
    STORAGE_ERROR="Storage '$name' liefert keine nutzbaren Größenangaben"
    return 1
  fi
  # pvesm status: Größen in KiB
  need=$(( disk_gb * 1024 * 1024 ))
  reserve=$(( 5 * 1024 * 1024 ))
  case "$type" in
    lvmthin|zfspool|btrfs)
      quarter=$(( total / 4 ))
      if [ "$quarter" -gt "$reserve" ]; then reserve="$quarter"; fi
      ;;
  esac
  allowed=$(( avail - reserve ))
  if [ "$allowed" -lt "$need" ]; then
    local avail_gb=$(( avail / 1024 / 1024 )) reserve_gb=$(( reserve / 1024 / 1024 ))
    STORAGE_ERROR="Storage '$name' ($type) hat nicht genug Platz: ${disk_gb} GB nötig, ${avail_gb} GB frei, davon ${reserve_gb} GB Reserve nötig"
    return 1
  fi
  return 0
}

storage_candidates() {
  local active capable name s
  active=$(pvesm status 2>/dev/null | awk 'NR>1{print $1}' | tr '\n' ' ' || true)
  capable=$(awk '
    /^[^ \t#][^:]*:/ { split($0, a, ":"); name = a[2]; gsub(/^[ \t]+|[ \t]+$/, "", name) }
    /^[ \t]*content[ \t]/ && (index($0, "images") || index($0, "rootdir")) { print name }
  ' /etc/pve/storage.cfg 2>/dev/null | tr '\n' ' ' || true)
  local preferred=" local-lvm local-zfs local-btrfs "
  for s in local-lvm local-zfs local-btrfs; do
    case " $active " in *" $s "*) echo "$s" ;; esac
  done
  if [ -n "$capable" ]; then
    for name in $capable; do
      case " $active " in *" $name "*)
        case "$preferred" in *" $name "*) ;; *) echo "$name" ;; esac
      esac
    done
  else
    for name in $active; do
      case "$preferred" in *" $name "*) ;; *) echo "$name" ;; esac
    done
  fi
}

health_check() {
  local i
  for i in $(seq 1 30); do
    if pct exec "$CTID" -- bash -c 'curl -kfsS https://127.0.0.1/api/health >/dev/null 2>&1'; then
      return 0
    fi
    sleep 2
  done
  return 1
}

resolve_ctid() {
  if [ -n "$CTID" ]; then
    if ! id_in_use "$CTID"; then
      fail "Container/VM mit ID $CTID existiert nicht."
    fi
    return 0
  fi
  local id name
  for id in $(pct list 2>/dev/null | awk 'NR>1{print $1}'); do
    name=$(pct config "$id" 2>/dev/null | awk -F': ' '$1=="hostname"{print $2; exit}' || true)
    if [ "$name" = "$CT_HOSTNAME" ]; then
      CTID="$id"
      return 0
    fi
  done
  fail "Kein bestehender Container mit Hostname '$CT_HOSTNAME' gefunden. Bitte --id <VMID> angeben (siehe 'pct list')."
}

# ============================================================
# Modi: update / status / uninstall
# ============================================================
if [ "$MODE" = "update" ]; then
  CURRENT_PHASE="Update"
  resolve_ctid
  msg "Aktualisiere Feuerwehr-Kataster in Container $CTID..."
  CT_STATE=$(pct status "$CTID" 2>/dev/null || true)
  if [[ "$CT_STATE" != *"running"* ]]; then
    pct start "$CTID" || fail "Container $CTID konnte nicht gestartet werden."
    sleep 5
  fi
  pct exec "$CTID" -- bash -c "cd /opt/feuerwehr-kataster && FEUERWEHR_KATASTER_REF='$REPO_REF' bash update.sh" \
    || fail "Update in Container $CTID fehlgeschlagen (Ausgabe oben)."
  if health_check; then
    msg "Update abgeschlossen – Anwendung antwortet auf /api/health."
  else
    fail "Update lief durch, aber /api/health antwortet nicht. Logs: pct exec $CTID -- bash -c 'cd /opt/feuerwehr-kataster && docker compose logs --tail=50'"
  fi
  exit 0
fi

if [ "$MODE" = "status" ]; then
  CURRENT_PHASE="Status"
  resolve_ctid
  CT_STATE=$(pct status "$CTID" 2>/dev/null || true)
  echo "Container:      $CTID ($(pct config "$CTID" 2>/dev/null | awk -F': ' '$1=="hostname"{print $2}' || true))"
  echo "Status:         $CT_STATE"
  echo "Onboot:         $(pct config "$CTID" 2>/dev/null | awk -F': ' '$1=="onboot"{print $2}' || true)"
  echo "Rootfs:         $(pct config "$CTID" 2>/dev/null | awk -F': ' '$1=="rootfs"{print $2}' || true)"
  if [[ "$CT_STATE" == *"running"* ]]; then
    CT_IP=$(pct exec "$CTID" -- hostname -I 2>/dev/null | grep -Eo '([0-9]{1,3}\.){3}[0-9]{1,3}' | head -1 || true)
    echo "IP:             ${CT_IP:-unbekannt}"
    if [ -n "$CT_IP" ]; then echo "Adresse:        https://$CT_IP"; fi
    if health_check; then echo "Healthcheck:    OK (/api/health)"; else echo "Healthcheck:    FEHLGESCHLAGEN"; fi
  else
    echo "Healthcheck:    übersprungen (Container gestoppt)"
  fi
  exit 0
fi

if [ "$MODE" = "uninstall" ]; then
  CURRENT_PHASE="Uninstall"
  resolve_ctid
  if [ "$ASSUME_YES" != "1" ]; then
    if [ "$NON_INTERACTIVE" = "1" ]; then
      fail "Zum Entfernen von Container $CTID ist --yes erforderlich (löscht Container, Datenbank und Kartenmaterial endgültig)."
    fi
    if command -v whiptail >/dev/null 2>&1; then
      whiptail --yesno "Container $CTID ($CT_HOSTNAME) wirklich endgültig entfernen?\n\nDatenbank, Fotos, Kartenmaterial und Konfiguration werden gelöscht." 12 64 --title "$APP deinstallieren" || fail "Abgebrochen."
    else
      read -r -p "Container $CTID wirklich endgültig entfernen? [j/N] " ANSWER
      [[ "$ANSWER" =~ ^[jJyY]$ ]] || fail "Abgebrochen."
    fi
  fi
  msg "Entferne Container $CTID (inkl. Daten)..."
  pct stop "$CTID" >/dev/null 2>&1 || true
  pct destroy "$CTID" --purge || fail "Container $CTID konnte nicht entfernt werden. Manuell prüfen: pct list"
  msg "Container $CTID wurde entfernt."
  exit 0
fi

# ============================================================
# Installation (interaktiv oder non-interactive)
# ============================================================
ask_input() {
  whiptail --inputbox "$1" "$2" "$3" "$4" --title "$APP installieren" 3>&1 1>&2 2>&3
}
abort_by_user() { warn "Abgebrochen."; exit 1; }
ensure_whiptail() {
  if ! command -v whiptail >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y whiptail >/dev/null \
      || fail "whiptail konnte nicht installiert werden. Bitte manuell installieren: apt-get install whiptail"
  fi
}

if [ "$NON_INTERACTIVE" != "1" ]; then
  ensure_whiptail
fi

# --- Container-ID ---
if [ -z "$CTID" ]; then
  NEXT_ID=$(get_next_id) || fail "Konnte keine freie Container-ID finden."
  if [ "$NON_INTERACTIVE" = "1" ]; then
    CTID="$NEXT_ID"
  else
    while true; do
      CTID=$(ask_input "Container-ID (frei wählbar)\nVorschlag: nächste freie ID" 10 60 "$NEXT_ID") || abort_by_user
      CTID=$(echo "$CTID" | tr -dc '0-9')
      if ! [[ "$CTID" =~ ^[0-9]+$ ]] || [ "$CTID" -lt 100 ] || [ "$CTID" -gt 999999999 ]; then
        whiptail --msgbox "Die Container-ID muss eine ganze Zahl zwischen 100 und 999999999 sein." 8 55 --title "$APP installieren"
        continue
      fi
      if id_in_use "$CTID"; then
        NEXT_ID=$(get_next_id) || NEXT_ID=201
        whiptail --msgbox "Container-ID $CTID ist bereits vergeben (Container oder VM).\nNächste freie ID: $NEXT_ID" 9 55 --title "$APP installieren"
        continue
      fi
      break
    done
  fi
fi
if ! [[ "$CTID" =~ ^[0-9]+$ ]] || [ "$CTID" -lt 100 ] || [ "$CTID" -gt 999999999 ]; then
  fail "Ungültige Container-ID '$CTID' (erlaubt: 100–999999999)."
fi
if id_in_use "$CTID"; then
  fail "Container-ID $CTID ist bereits vergeben (Container oder VM). Bitte freie ID wählen (siehe 'pct list' / 'qm list')."
fi

# --- Hostname ---
if [ "$NON_INTERACTIVE" != "1" ]; then
  while true; do
    CT_HOSTNAME=$(ask_input "Hostname des Containers" 9 60 "$CT_HOSTNAME") || abort_by_user
    if [[ "$CT_HOSTNAME" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then break; fi
    whiptail --msgbox "Hostname ungültig.\nErlaubt: Kleinbuchstaben, Ziffern und Bindestriche, max. 63 Zeichen, muss mit Schrift anfangen/enden." 10 60 --title "$APP installieren"
  done
fi
if ! [[ "$CT_HOSTNAME" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then
  fail "Ungültiger Hostname '$CT_HOSTNAME' (Kleinbuchstaben, Ziffern, Bindestriche, max. 63 Zeichen)."
fi

# --- Wehrname ---
WEHRNAME="$WEHRNAME_ARG"
if [ "$NON_INTERACTIVE" != "1" ]; then
  while true; do
    WEHRNAME=$(ask_input "Name eurer Feuerwehr (erscheint in der App)" 9 60 "$WEHRNAME") || abort_by_user
    if [ -n "$WEHRNAME" ] && ! [[ "$WEHRNAME" == *$'\n'* || "$WEHRNAME" == *$'\r'* ]]; then break; fi
    whiptail --msgbox "Bitte den Namen der Feuerwehr angeben (eine Zeile, ohne Zeilenumbruch)." 9 60 --title "$APP installieren"
  done
elif [ -z "$WEHRNAME" ]; then
  WEHRNAME="Musterwehr"
  warn "Kein WEHRNAME/--wehrname angegeben – verwende 'Musterwehr' (kann später in der App geändert werden)."
fi

# --- Storage (mit Platz-/Reserveprüfung vor pct create) ---
DISK_GB="${DISK_GB_ARG:-32}"
if ! [[ "$DISK_GB" =~ ^[0-9]+$ ]] || [ "$DISK_GB" -lt 8 ] || [ "$DISK_GB" -gt 500 ]; then
  fail "Ungültige Disk-Größe '$DISK_GB' (erlaubt: 8–500 GB)."
fi
RADIUS="${RADIUS_ARG:-20}"
if ! [[ "$RADIUS" =~ ^[0-9]+([.][0-9]+)?$ ]] || ! awk -v r="$RADIUS" 'BEGIN{exit !(r>=1 && r<=200)}'; then
  fail "Ungültiger Radius '$RADIUS' (erlaubt: 1–200 km)."
fi

if [ -n "$STORAGE_ARG" ]; then
  STORAGE="$STORAGE_ARG"
  if ! storage_has_room "$STORAGE" "$DISK_GB"; then
    fail "$STORAGE_ERROR. Bitte anderen Storage mit --storage wählen oder Platz schaffen."
  fi
else
  mapfile -t ALL_CANDIDATES < <(storage_candidates || true)
  VIABLE=()
  if [ "${#ALL_CANDIDATES[@]}" -gt 0 ]; then
    for s in "${ALL_CANDIDATES[@]}"; do
      if storage_has_room "$s" "$DISK_GB"; then
        VIABLE+=("$s")
      fi
    done
  fi
  if [ "${#VIABLE[@]}" -eq 0 ]; then
    fail "Kein Storage hat genug Platz für ${DISK_GB} GB inkl. Reserve (25 % bei Thin-Pools, sonst 5 GB). Bitte Platz schaffen oder --disk verringern. Prüfen: pvesm status"
  fi
  if [ "$NON_INTERACTIVE" = "1" ]; then
    STORAGE="${VIABLE[0]}"
  else
    MENU_ITEMS=()
    for s in "${VIABLE[@]}"; do
      INFO=$(storage_info "$s")
      read -r TYPE STATUS _ _ AVAIL <<< "$INFO"
      MENU_ITEMS+=("$s" "$TYPE ($STATUS), frei: $(( AVAIL / 1024 / 1024 )) GB")
    done
    STORAGE=$(whiptail --menu "Auf welchem Storage soll der Container liegen?\n(Es werden nur Storages mit genug Platz angeboten.)" \
      16 68 8 "${MENU_ITEMS[@]}" --title "$APP installieren" 3>&1 1>&2 2>&3) || abort_by_user
    if ! storage_has_room "$STORAGE" "$DISK_GB"; then
      fail "$STORAGE_ERROR"
    fi
  fi
fi

# --- Bridge ---
BRIDGE="${BRIDGE_ARG:-vmbr0}"
if [ "$NON_INTERACTIVE" != "1" ]; then
  while true; do
    BRIDGE=$(ask_input "Netzwerk-Bridge" 9 60 "$BRIDGE") || abort_by_user
    if [[ "$BRIDGE" =~ ^[A-Za-z0-9._-]+$ ]] && ip link show "$BRIDGE" >/dev/null 2>&1; then break; fi
    whiptail --msgbox "Bridge '$BRIDGE' nicht gefunden.\nBitte den exakten Bridge-Namen angeben (siehe 'ip link' auf dem Host)." 10 60 --title "$APP installieren"
  done
else
  if ! ip link show "$BRIDGE" >/dev/null 2>&1; then
    fail "Netzwerk-Bridge '$BRIDGE' nicht gefunden (siehe 'ip link')."
  fi
fi

# --- Bundesland / Standort / Radius ---
BUNDESLAND="$BUNDESLAND_ARG"
if [ "$SKIP_TILES" != "1" ]; then
  if [ -z "$BUNDESLAND" ]; then
    if [ "$NON_INTERACTIVE" = "1" ]; then
      fail "Kein --bundesland angegeben (oder --skip-tiles verwenden). Hilfe: install.sh --help"
    fi
    BUNDESLAND=$(whiptail --menu "In welchem Bundesland liegt eure Feuerwehr?\n(für den automatischen Kartendownload)" 22 60 16 \
      "baden-wuerttemberg" "Baden-Württemberg" \
      "bayern" "Bayern" \
      "berlin" "Berlin" \
      "brandenburg" "Brandenburg" \
      "bremen" "Bremen" \
      "hamburg" "Hamburg" \
      "hessen" "Hessen" \
      "mecklenburg-vorpommern" "Mecklenburg-Vorpommern" \
      "niedersachsen" "Niedersachsen" \
      "nordrhein-westfalen" "Nordrhein-Westfalen" \
      "rheinland-pfalz" "Rheinland-Pfalz" \
      "saarland" "Saarland" \
      "sachsen" "Sachsen" \
      "sachsen-anhalt" "Sachsen-Anhalt" \
      "schleswig-holstein" "Schleswig-Holstein" \
      "thueringen" "Thüringen" \
      --title "$APP installieren" 3>&1 1>&2 2>&3) || abort_by_user
  fi
  if ! valid_bundesland "$BUNDESLAND"; then
    fail "Unbekanntes Bundesland '$BUNDESLAND' (siehe --help / Installationsmenü)."
  fi

  STANDORT="$STANDORT_ARG"
  if [ -z "$STANDORT" ]; then
    if [ "$NON_INTERACTIVE" = "1" ]; then
      warn "Kein --standort angegeben – Kartenmaterial wird übersprungen."
      SKIP_TILES=1
    else
      while true; do
        STANDORT=$(ask_input "Adresse oder Ort eures Gerätehauses\n(Mittelpunkt des Kartenausschnitts)" 10 60 "") || abort_by_user
        [ -n "$STANDORT" ] && break
        whiptail --msgbox "Bitte eine Adresse oder einen Ort angeben (wird für den Kartenausschnitt gebraucht)." 9 60 --title "$APP installieren"
      done
    fi
  fi
else
  STANDORT="$STANDORT_ARG"
fi

# Platzprüfung mit der tatsächlichen Disk-Größe erneut ausführen
if ! storage_has_room "$STORAGE" "$DISK_GB"; then
  fail "$STORAGE_ERROR"
fi

# --- Admin-Passwort ---
if [ -n "$PASSWORD_ARG" ]; then
  if ! is_valid_password "$PASSWORD_ARG"; then
    fail "--password/APP_PASSWORD muss 12–200 Zeichen lang sein und darf weder leer noch nur Leerzeichen sein."
  fi
elif [ "$NON_INTERACTIVE" != "1" ]; then
  while true; do
    PW1=$(whiptail --passwordbox "Admin-Startpasswort (mind. 12 Zeichen)\nLeer lassen = sicheres Passwort automatisch erzeugen" 11 64 --title "$APP installieren" 3>&1 1>&2 2>&3) || abort_by_user
    if [ -z "$PW1" ]; then break; fi
    if ! is_valid_password "$PW1"; then
      whiptail --msgbox "Das Passwort muss mindestens 12 Zeichen haben." 8 55 --title "$APP installieren"
      continue
    fi
    PW2=$(whiptail --passwordbox "Admin-Passwort wiederholen" 9 60 --title "$APP installieren" 3>&1 1>&2 2>&3) || abort_by_user
    if [ "$PW1" != "$PW2" ]; then
      whiptail --msgbox "Die Passwörter stimmen nicht überein." 8 55 --title "$APP installieren"
      continue
    fi
    PASSWORD_ARG="$PW1"
    break
  done
fi
if [ -n "$PASSWORD_ARG" ]; then
  ADMIN_PASSWORD="$PASSWORD_ARG"
else
  ADMIN_PASSWORD=$(openssl rand -hex 12)
fi
if ! is_valid_password "$ADMIN_PASSWORD"; then
  fail "Admin-Passwort ungültig (12–200 Zeichen, keine Zeilenumbrüche)."
fi

# --- Bestätigung (nur interaktiv) ---
if [ "$NON_INTERACTIVE" != "1" ]; then
  SUMMARY="Container-ID: $CTID\nHostname: $CT_HOSTNAME\nFeuerwehr: $WEHRNAME\nStorage: $STORAGE (${DISK_GB} GB)\nBridge: $BRIDGE"
  if [ "$SKIP_TILES" = "1" ]; then
    SUMMARY="$SUMMARY\nKartenmaterial: wird übersprungen"
  else
    SUMMARY="$SUMMARY\nBundesland: $BUNDESLAND\nStandort: $STANDORT\nKarten-Umkreis: ${RADIUS} km"
  fi
  SUMMARY="$SUMMARY\nAdmin-Passwort: $([ -n "$PASSWORD_ARG" ] && echo 'von dir gesetzt' || echo 'wird automatisch erzeugt')\n\nJetzt Container erstellen und Anwendung installieren?"
  whiptail --yesno "$SUMMARY" 20 66 --title "$APP installieren" || abort_by_user
fi

if [ "$REPO_REF" = "main" ]; then
  warn "Es wird der bewegliche Branch 'main' installiert. Für reproduzierbare Installationen FEUERWEHR_KATASTER_REF=<Tag|SHA> setzen."
fi

# --- Koordinaten früh auflösen ---
WEHR_LAT=""
WEHR_LNG=""
if [ "$SKIP_TILES" != "1" ] && [ -n "$STANDORT" ]; then
  if command -v python3 >/dev/null 2>&1; then
    CURRENT_PHASE="Geocoding"
    msg "Ermittle Koordinaten für: $STANDORT"
    ENCODED=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$STANDORT")
    if GEO=$(curl -fsSL --retry 2 --connect-timeout 10 --max-time 30 -H "User-Agent: feuerwehr-kataster-install" \
      "https://nominatim.openstreetmap.org/search?q=${ENCODED}&format=json&limit=1"); then
      WEHR_LAT=$(echo "$GEO" | python3 -c "import json,sys
try:
  d = json.load(sys.stdin)
  print(d[0]['lat'] if d else '')
except Exception:
  print('')")
      WEHR_LNG=$(echo "$GEO" | python3 -c "import json,sys
try:
  d = json.load(sys.stdin)
  print(d[0]['lon'] if d else '')
except Exception:
  print('')")
    fi
  else
    warn "python3 auf dem Host nicht gefunden – Standort wird vorab nicht aufgelöst (setup-tiles.sh versucht es später erneut)."
  fi
fi
if [ -n "$WEHR_LAT" ] && [ -n "$WEHR_LNG" ]; then
  msg "Standort gefunden: $WEHR_LAT, $WEHR_LNG (die Karte startet direkt dort)"
elif [ "$SKIP_TILES" != "1" ]; then
  warn "Adresse konnte vorab nicht aufgelöst werden – die Karte startet mit der Deutschland-Übersicht."
  msg "setup-tiles.sh versucht die Auflösung beim Kartenaufbau erneut."
fi

# --- Template ---
CURRENT_PHASE="Template"
PVE_MAJOR=$(pveversion 2>/dev/null | sed -n 's/.*pve-manager\/\([0-9][0-9]*\).*/\1/p' || true)
if [ -n "$PVE_MAJOR" ] && [ "$PVE_MAJOR" -ge 9 ] 2>/dev/null; then DEBVER=13; else DEBVER=12; fi
HOST_ARCH=$(dpkg --print-architecture 2>/dev/null || true)
if [ -z "$HOST_ARCH" ]; then
  case "$(uname -m)" in
    x86_64) HOST_ARCH=amd64 ;;
    aarch64|arm64) HOST_ARCH=arm64 ;;
    *) fail "Nicht unterstützte Host-Architektur: $(uname -m)" ;;
  esac
fi
msg "Lade Debian-${DEBVER}-Vorlage (${HOST_ARCH}) (falls noch nicht vorhanden) – das kann einige Minuten dauern..."
pveam update >/dev/null || fail "pveam update fehlgeschlagen (Netzverbindung/Katalog). Bitte erneut versuchen."
TEMPLATE=$(pveam available --section system | grep "debian-${DEBVER}-standard_.*_${HOST_ARCH}" | awk '{print $2}' | tail -1 || true)
[ -n "$TEMPLATE" ] || fail "Konnte keine Debian-${DEBVER}-Vorlage für Architektur ${HOST_ARCH} finden."

TEMPLATE_STORAGE="local"
template_present() {
  pveam list "$TEMPLATE_STORAGE" 2>/dev/null | grep -F "$TEMPLATE" >/dev/null && return 0
  pvesm list "$TEMPLATE_STORAGE" --content vztmpl 2>/dev/null | grep -F "vztmpl/$TEMPLATE" >/dev/null && return 0
  pvesm path "${TEMPLATE_STORAGE}:vztmpl/$TEMPLATE" >/dev/null 2>&1 && return 0
  return 1
}
if ! template_present; then
  pveam download "$TEMPLATE_STORAGE" "$TEMPLATE" || fail "Template-Download fehlgeschlagen. Bitte Platz auf Storage '$TEMPLATE_STORAGE' und Netzverbindung prüfen."
  template_present || warn "Template '$TEMPLATE' in den Storage-Listen nicht bestaetigt gefunden (Download selbst war erfolgreich). Weiter geht es – scheitert 'pct create', mit 'pveam list $TEMPLATE_STORAGE' pruefen."
fi

# --- Container erstellen ---
CURRENT_PHASE="Container anlegen"
create_ct() {
  pct create "$CTID" "${TEMPLATE_STORAGE}:vztmpl/$TEMPLATE" \
    --hostname "$CT_HOSTNAME" \
    --cores 2 \
    --memory 6144 \
    --swap 1024 \
    --rootfs "$STORAGE:$DISK_GB" \
    --net0 "name=eth0,bridge=$BRIDGE,ip=dhcp" \
    --features nesting=1,keyctl=1 \
    --unprivileged 1 \
    --onboot 1 \
    --description "Feuerwehr-Kataster - Loeschwasser- und Einsatzpunkt-Kataster (LXC)"
}
msg "Erstelle LXC-Container $CTID ($CT_HOSTNAME)..."
if ! create_ct; then
  NEW_ID=$(get_next_id || true)
  if [ -n "$NEW_ID" ] && [ "$NEW_ID" != "$CTID" ] && ! id_in_use "$CTID"; then
    warn "Container-Erstellung mit ID $CTID fehlgeschlagen – versuche es mit freier ID $NEW_ID."
    CTID="$NEW_ID"
    create_ct || fail "pct create fehlgeschlagen (Details oben). Teilweise angelegte Container prüfen: pct list – ggf. 'pct destroy <ID> --force'."
  else
    fail "pct create fehlgeschlagen (Details oben). Teilweise angelegte Container prüfen: pct list – ggf. 'pct destroy $CTID --force'."
  fi
fi

pct start "$CTID" || fail "Container $CTID konnte nicht gestartet werden. Manuell starten mit: pct start $CTID"
CURRENT_PHASE="Container-Start"
msg "Warte, bis der Container bereit ist und eine IPv4-Adresse hat (bis zu ~3 Minuten)..."
IP=""
for _ in $(seq 1 90); do
  IP=$(pct exec "$CTID" -- hostname -I 2>/dev/null | grep -Eo '([0-9]{1,3}\.){3}[0-9]{1,3}' | head -1 || true)
  [ -n "$IP" ] && break
  sleep 2
done
[ -n "$IP" ] || fail "Konnte keine IPv4-Adresse für Container $CTID ermitteln (DHCP zu langsam?). Prüfen mit: pct enter $CTID"
msg "Container-IP: $IP (das Zertifikat wird direkt für diese Adresse ausgestellt)"

# --- Docker installieren ---
CURRENT_PHASE="Docker installieren"
msg "Installiere Docker (offizielles Docker-Repository mit Fingerprint-Prüfung)..."
# shellcheck disable=SC2016
pct exec "$CTID" -- bash -c '
set -Eeuo pipefail
export DEBIAN_FRONTEND=noninteractive
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
apt_retry() {
  local i
  for i in 1 2 3 4 5; do
    "$@" && return 0
    sleep 10
  done
  return 1
}
apt_retry apt-get update -qq
apt_retry apt-get install -y ca-certificates curl gnupg git >/dev/null
install -m 0755 -d /etc/apt/keyrings
curl -fsSL --retry 3 https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
FPR=$(gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc 2>/dev/null | awk -F: "\$1==\"fpr\"{print \$10; exit}")
if [ "$FPR" != "9DC858229FC7DD38854AE2D88D81803C0EBFCD88" ]; then
  echo "Docker-GPG-Fingerprint falsch ($FPR) – Installation abgebrochen." >&2
  exit 1
fi
chmod a+r /etc/apt/keyrings/docker.asc
ARCH=$(dpkg --print-architecture)
CODENAME=$(. /etc/os-release && echo "$VERSION_CODENAME")
echo "deb [arch=$ARCH signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $CODENAME stable" > /etc/apt/sources.list.d/docker.list
apt_retry apt-get update -qq
apt_retry apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
dpkg -s docker-ce >/dev/null 2>&1 && systemctl is-active --quiet docker || systemctl start docker
' || fail "Docker-Installation im Container fehlgeschlagen (Ausgabe oben)."

# --- Repo klonen ---
CURRENT_PHASE="Repository laden"
msg "Lade die Anwendung aus dem Repository (Ref: $REPO_REF)..."
if [[ "$REPO_REF" =~ ^[0-9a-f]{40}$ ]]; then
  pct exec "$CTID" -- git clone --depth 1 "$GH_REPO.git" /opt/feuerwehr-kataster \
    || fail "git clone fehlgeschlagen (Netzverbindung im Container prüfen)."
  pct exec "$CTID" -- bash -c "git -C /opt/feuerwehr-kataster fetch --depth 1 origin $REPO_REF && git -C /opt/feuerwehr-kataster checkout --detach FETCH_HEAD" \
    || fail "Checkout des Commits $REPO_REF fehlgeschlagen."
else
  pct exec "$CTID" -- git clone --depth 1 --branch "$REPO_REF" "$GH_REPO.git" /opt/feuerwehr-kataster \
    || fail "git clone (Branch/Tag '$REPO_REF') fehlgeschlagen (Netzverbindung im Container prüfen)."
fi

# --- .env schreiben ---
CURRENT_PHASE="Konfiguration"
DB_PASSWORD=$(openssl rand -hex 16)
JWT_SECRET=$(openssl rand -hex 32)
ENV_TMP=$(mktemp)
{
  echo "DB_NAME=kataster"
  echo "DB_USER=kataster"
  echo "DB_PASSWORD=$DB_PASSWORD"
  echo "JWT_SECRET=$JWT_SECRET"
  echo "ADMIN_PASSWORD=$(esc_env "$ADMIN_PASSWORD")"
  echo "WEHRNAME=$(esc_env "$WEHRNAME")"
  if [ -n "$WEHR_LAT" ] && [ -n "$WEHR_LNG" ]; then
    echo "WEHR_LAT=$WEHR_LAT"
    echo "WEHR_LNG=$WEHR_LNG"
  fi
  echo "WEHR_VIEW_RADIUS=${RADIUS:-20}"
} > "$ENV_TMP"
pct push "$CTID" "$ENV_TMP" /opt/feuerwehr-kataster/.env \
  || fail "Konnte .env nicht in den Container kopieren (/opt/feuerwehr-kataster vorhanden?)."
pct exec "$CTID" -- chmod 600 /opt/feuerwehr-kataster/.env \
  || warn ".env-Rechte konnten nicht auf 600 gesetzt werden – bitte im Container prüfen."
rm -f "$ENV_TMP"
ENV_TMP=""
msg "Admin-Startpasswort (bitte jetzt notieren, wird am Ende wiederholt): $ADMIN_PASSWORD"

# --- Zertifikat ---
CURRENT_PHASE="Zertifikat"
msg "Erzeuge TLS-Zertifikat für $IP..."
pct exec "$CTID" -- bash /opt/feuerwehr-kataster/generate-cert.sh "$IP" \
  || fail "Zertifikat-Erzeugung fehlgeschlagen. Manuell wiederholbar mit: pct exec $CTID -- bash /opt/feuerwehr-kataster/generate-cert.sh $IP"

# --- Anwendung starten ---
CURRENT_PHASE="Anwendung starten"
msg "Starte die Anwendung (Datenbank, Backend, Oberflächen) – der Build kann einige Minuten dauern..."
pct exec "$CTID" -- bash -c "cd /opt/feuerwehr-kataster && docker compose --env-file .env up -d --build postgis backend admin-web einsatz-pwa caddy" \
  || fail "docker compose up fehlgeschlagen. Logs: pct exec $CTID -- bash -c 'cd /opt/feuerwehr-kataster && docker compose logs'"

# --- Kartenmaterial ---
TILES_STATUS="übersprungen"
if [ "$SKIP_TILES" != "1" ]; then
  CURRENT_PHASE="Kartenmaterial"
  TILES_STATUS="ok"
  msg "Baue automatisch das Kartenmaterial für einen Umkreis von ${RADIUS}km um '$STANDORT'..."
  msg "Das dauert je nach Ausschnittgröße 10 bis 30 Minuten. Die App ist in der Zwischenzeit bereits nutzbar,"
  msg "nur die Kartenkacheln erscheinen erst danach."
  if ! pct exec "$CTID" -- bash /opt/feuerwehr-kataster/setup-tiles.sh "$BUNDESLAND" "$STANDORT" "$RADIUS" "$WEHR_LAT" "$WEHR_LNG"; then
    TILES_STATUS="fehlgeschlagen"
    warn "Der automatische Kartenaufbau ist fehlgeschlagen. Siehe README.md, Abschnitt 'Kartenmaterial', zum manuellen Nachholen. Die Anwendung selbst läuft weiter."
  fi

  CURRENT_PHASE="Kartenserver starten"
  msg "Starte den Kartenserver..."
  if pct exec "$CTID" -- bash -c "cd /opt/feuerwehr-kataster && docker compose --env-file .env up -d tileserver"; then
    [ "$TILES_STATUS" = "ok" ] || TILES_STATUS="gestartet, aber ohne Kartenmaterial (siehe oben)"
  else
    TILES_STATUS="fehlgeschlagen"
    warn "Kartenserver konnte nicht gestartet werden. Starten nach dem Kartenaufbau mit: docker compose --env-file .env up -d tileserver"
  fi
fi

# --- Speicherplatz-Prüfung ---
CURRENT_PHASE="Speicherplatz-Prüfung"
msg "Richte tägliche Speicherplatz-Prüfung ein..."
pct exec "$CTID" -- bash /opt/feuerwehr-kataster/check-disk.sh \
  || warn "Speicherplatz-Prüfung konnte nicht angelegt werden – manuell: bash check-disk.sh"
pct exec "$CTID" -- bash -c "
  command -v crontab >/dev/null 2>&1 || apt-get install -y cron >/dev/null 2>&1
  (crontab -l 2>/dev/null | grep -v check-disk.sh || true; echo '0 6 * * * cd /opt/feuerwehr-kataster && bash check-disk.sh >/dev/null 2>&1') | crontab -
" || warn "Cron-Job für die Speicherplatz-Prüfung konnte nicht eingerichtet werden – bitte manuell prüfen (crontab -e)."

# --- Healthcheck ---
CURRENT_PHASE="Verifikation"
DEGRADED=0
msg "Prüfe, ob die Anwendung antwortet..."
if ! health_check; then
  DEGRADED=1
  warn "Die Anwendung antwortet nach ~1 Minute nicht auf /api/health."
  warn "Bitte Logs prüfen: pct exec $CTID -- bash -c 'cd /opt/feuerwehr-kataster && docker compose ps && docker compose logs --tail=50'"
fi

echo ""
echo "=================================================================="
echo " $APP wurde installiert."
echo ""
echo "  Container:          $CTID ($CT_HOSTNAME)"
echo "  Adresse:            https://$IP  (Port 443)"
echo "  Admin-Benutzername: admin"
echo "  Admin-Passwort:     $ADMIN_PASSWORD"
echo "  Kartenmaterial:     $TILES_STATUS"
echo ""
if [ "$DEGRADED" -ne 0 ]; then
  echo "  ACHTUNG: Die Gesundheitsprüfung ist fehlgeschlagen (siehe Warnung"
  echo "  oben) – die Anwendung läuft möglicherweise nicht vollständig."
  echo ""
fi
echo "  WICHTIG:"
echo "  - Der Browser wird beim ersten Aufruf vor dem Zertifikat warnen"
echo "    (selbstsigniert, aber genau für $IP ausgestellt) - das ist normal,"
echo "    einmal bestätigen bzw. das Zertifikat als vertrauenswürdig hinterlegen"
echo "    (siehe README.md, Abschnitt 'TLS-Zertifikat')."
echo "  - Diese Adresse nur über euer VPN erreichbar machen,"
echo "    NICHT im öffentlichen Internet freigeben."
echo "  - Beim ersten Login das Admin-Passwort direkt ändern."
echo "  - Container öffnen:  pct enter $CTID"
echo "  - Update:            pct exec $CTID -- bash /opt/feuerwehr-kataster/update.sh"
echo "  - Status/Update/Deinstallation vom Host:"
echo "      bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)\" --status --id $CTID"
echo "      bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)\" --update --id $CTID"
echo "=================================================================="

exit "$DEGRADED"
