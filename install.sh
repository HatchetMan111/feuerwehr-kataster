#!/usr/bin/env bash
# ============================================================
# Feuerwehr-Kataster – Installer für Proxmox VE
# Wird DIREKT AUF DEM PROXMOX-HOST ausgeführt (nicht im Container):
#
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)"
#
# Gepinnte Version (empfohlen): Tag oder Commit-SHA in URL und
# Umgebungsvariable FEUERWEHR_KATASTER_REF setzen, z. B.:
#   FEUERWEHR_KATASTER_REF=v1.0.0 bash -c "$(curl -fsSL …/v1.0.0/install.sh)"
# Ohne REF wird unbelegt "main" verwendet (warnt das Skript).
# ============================================================
set -Eeuo pipefail

APP="Feuerwehr-Kataster"
GH_REPO="https://github.com/HatchetMan111/feuerwehr-kataster"
REPO_REF="${FEUERWEHR_KATASTER_REF:-main}"

CTID=""
ADMIN_PASSWORD=""
ENV_TMP=""

msg()  { echo -e "\n\033[1;32m[$APP]\033[0m $1"; }
warn() { echo -e "\n\033[1;33m[$APP] Hinweis:\033[0m $1"; }
fail() { echo -e "\n\033[1;31m[$APP] Fehler:\033[0m $1" >&2; exit 1; }

# shellcheck disable=SC2317
cleanup() {
  [ -n "$ENV_TMP" ] && rm -f "$ENV_TMP"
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
trap cleanup EXIT
trap on_interrupt INT TERM

if [ "$EUID" -ne 0 ]; then
  fail "Bitte als root auf dem Proxmox-Host ausführen."
fi

if ! command -v pveversion >/dev/null 2>&1; then
  fail "Dieses Skript muss auf einem Proxmox-VE-Host ausgeführt werden (pveversion nicht gefunden)."
fi

if ! command -v whiptail >/dev/null 2>&1; then
  if ! apt-get update -qq || ! apt-get install -y whiptail; then
    fail "whiptail konnte nicht installiert werden (apt-get-Fehler oben). Bitte manuell installieren: apt-get install whiptail"
  fi
fi

# Nächste freie Container-ID (cluster-weit über pvesh; Fallback lokal ab 201)
get_next_id() {
  local nid=""
  nid=$(pvesh get /cluster/nextid 2>/dev/null | head -1 | tr -dc '0-9' || true)
  if [[ "$nid" =~ ^[0-9]+$ ]]; then
    echo "$nid"
    return 0
  fi
  nid=201
  while pct status "$nid" >/dev/null 2>&1; do
    nid=$((nid + 1))
  done
  echo "$nid"
}

ask_input() {
  # $1=prompt $2=height $3=width $4=default ; Abbruch (Esc/Cancel) -> Rückgabe != 0
  whiptail --inputbox "$1" "$2" "$3" "$4" --title "$APP installieren" 3>&1 1>&2 2>&3
}
abort_by_user() { warn "Abgebrochen."; exit 1; }

NEXT_ID=$(get_next_id)

# Eingabe prüfen: numerisch, im gültigen VMID-Bereich (100–999999999) und frei
while true; do
  CTID=$(ask_input "Container-ID (frei wählbar)\nVorschlag: nächste freie ID" 10 60 "$NEXT_ID") \
    || abort_by_user
  CTID=$(echo "$CTID" | tr -dc '0-9')
  if ! [[ "$CTID" =~ ^[0-9]+$ ]] || [ "$CTID" -lt 100 ] || [ "$CTID" -gt 999999999 ]; then
    whiptail --msgbox "Die Container-ID muss eine ganze Zahl zwischen 100 und 999999999 sein." 8 55 --title "$APP installieren"
    continue
  fi
  if pct status "$CTID" >/dev/null 2>&1; then
    NEXT_ID=$(get_next_id)
    whiptail --msgbox "Container-ID $CTID ist bereits vergeben.\nNächste freie ID: $NEXT_ID" 9 55 --title "$APP installieren"
    continue
  fi
  break
done

while true; do
  HOSTNAME=$(ask_input "Hostname des Containers" 9 60 feuerwehr-kataster) || abort_by_user
  if [[ "$HOSTNAME" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then break; fi
  whiptail --msgbox "Hostname ungültig.\nErlaubt: Kleinbuchstaben, Ziffern und Bindestriche, max. 63 Zeichen, muss mit Schrift anfangen/enden." 10 60 --title "$APP installieren"
done

while true; do
  WEHRNAME=$(ask_input "Name eurer Feuerwehr (erscheint in der App)" 9 60 "") || abort_by_user
  if [ -n "$WEHRNAME" ] && ! [[ "$WEHRNAME" == *$'\n'* || "$WEHRNAME" == *$'\r'* ]]; then break; fi
  whiptail --msgbox "Bitte den Namen der Feuerwehr angeben (eine Zeile, ohne Zeilenumbruch)." 9 60 --title "$APP installieren"
done

# Storage zur Auswahl anbieten statt Freitext: Einträge aus "pvesm status"
# (OHNE Argument – die nimmt kein <storage> an!), gefiltert auf Storages, die
# laut /etc/pve/storage.cfg Container-Rootfs aufnehmen koennen (content
# images/rootdir). local-lvm wird, falls vorhanden, zuerst angeboten.
storage_candidates() {
  local active capable name s
  # Listen auf eine Zeile mit Leerzeichen normalisieren (Zeilenumbrüche
  # wuerden sonst die " $name "-Muster unten brechen)
  active=$(pvesm status 2>/dev/null | awk 'NR>1{print $1}' | tr '\n' ' ' || true)
  capable=$(awk '
    /^[^ \t#][^:]*:/ { split($0, a, ":"); name = a[2]; gsub(/^[ \t]+|[ \t]+$/, "", name) }
    /^[ \t]*content[ \t]/ && (index($0, "images") || index($0, "rootdir")) { print name }
  ' /etc/pve/storage.cfg 2>/dev/null | tr '\n' ' ' || true)
  # Bevorzugte Reihenfolge: local-lvm, local-zfs, local-btrfs zuerst
  local preferred=" local-lvm local-zfs local-btrfs "
  for s in local-lvm local-zfs local-btrfs; do
    case " $active " in *" $s "*) echo "$s" ;; esac
  done
  # Dann alle faehigen (falls storage.cfg lesbar), sonst alle aktiven –
  # jeweils ohne Duplikate und ohne die oben schon ausgegebenen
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

mapfile -t STORAGE_CANDIDATES < <(storage_candidates || true)
if [ "${#STORAGE_CANDIDATES[@]}" -gt 0 ]; then
  STORAGE_MENU_ITEMS=()
  for s in "${STORAGE_CANDIDATES[@]}"; do
    DESC=$(pvesm status 2>/dev/null | awk -v n="$s" '$1==n{print $2" (Status: "$3")"; exit}' || true)
    [ -n "$DESC" ] || DESC="Storage"
    STORAGE_MENU_ITEMS+=("$s" "$DESC")
  done
  STORAGE=$(whiptail --menu "Auf welchem Storage soll der Container liegen?\n(Es werden nur Storages angeboten, die Container aufnehmen koennen.)" \
    16 65 8 "${STORAGE_MENU_ITEMS[@]}" --title "$APP installieren" 3>&1 1>&2 2>&3) || abort_by_user
else
  # Fallback: keine Storage-Liste ermittelbar -> Freitext, aber NICHT hart
  # blockieren (pct create meldet einen falschen Namen definitive oben).
  STORAGE=$(ask_input "Proxmox-Storage für den Container\n(Konnte keine Storage-Liste ermitteln – Name ggf. aus der Web-Oberfläche übernehmen)" 10 65 local-lvm) || abort_by_user
  if ! pvesm status 2>/dev/null | awk 'NR>1{print $1}' | grep -qx "$STORAGE"; then
    warn "Storage '$STORAGE' taucht in 'pvesm status' nicht auf. Die Installation läuft weiter – falls der Name falsch ist, scheitert gleich 'pct create' (dann mit 'pvesm status' den exakten Namen prüfen)."
  fi
fi

while true; do
  BRIDGE=$(ask_input "Netzwerk-Bridge" 9 60 vmbr0) || abort_by_user
  if [[ "$BRIDGE" =~ ^[A-Za-z0-9._-]+$ ]] && ip link show "$BRIDGE" >/dev/null 2>&1; then break; fi
  whiptail --msgbox "Bridge '$BRIDGE' nicht gefunden.\nBitte den exakten Bridge-Namen angeben (siehe 'ip link' auf dem Host)." 10 60 --title "$APP installieren"
done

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

while true; do
  STANDORT=$(ask_input "Adresse oder Ort eures Gerätehauses\n(Mittelpunkt des Kartenausschnitts)" 10 60 "") || abort_by_user
  [ -n "$STANDORT" ] && break
  whiptail --msgbox "Bitte eine Adresse oder einen Ort angeben (wird für den Kartenausschnitt gebraucht)." 9 60 --title "$APP installieren"
done

while true; do
  RADIUS=$(ask_input "Umkreis um diesen Standort in km\n(wie groß soll der Kartenausschnitt sein?)" 10 60 20) || abort_by_user
  if [[ "$RADIUS" =~ ^[0-9]+([.][0-9]+)?$ ]] && awk -v r="$RADIUS" 'BEGIN{exit !(r>=1 && r<=200)}'; then break; fi
  whiptail --msgbox "Bitte einen Umkreis zwischen 1 und 200 km angeben (Zahl, z. B. 20)." 9 60 --title "$APP installieren"
done

# Zusammenfassung bestätigen, bevor irgendwas angelegt wird
SUMMARY="Container-ID: $CTID\nHostname: $HOSTNAME\nFeuerwehr: $WEHRNAME\nStorage: $STORAGE\nBridge: $BRIDGE\nBundesland: $BUNDESLAND\nStandort: $STANDORT\nKarten-Umkreis: ${RADIUS} km\n\nJetzt Container erstellen und Anwendung installieren?"
whiptail --yesno "$SUMMARY" 18 65 --title "$APP installieren" || abort_by_user

if [ "$REPO_REF" = "main" ]; then
  warn "Es wird der bewegliche Branch 'main' installiert. Für reproduzierbare Installationen FEUERWEHR_KATASTER_REF=<Tag|SHA> setzen."
fi

# Koordinaten des Standorts früh auflösen: die Karte startet später direkt
# beim Gerätehaus statt mit einer Deutschland-Übersicht. setup-tiles.sh
# bekommt die Koordinaten weitergereicht und muss nicht erneut suchen.
WEHR_LAT=""
WEHR_LNG=""
if command -v python3 >/dev/null 2>&1; then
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
if [ -n "$WEHR_LAT" ] && [ -n "$WEHR_LNG" ]; then
  msg "Standort gefunden: $WEHR_LAT, $WEHR_LNG (die Karte startet direkt dort)"
else
  warn "Adresse konnte vorab nicht aufgelöst werden – die Karte startet mit der Deutschland-Übersicht."
  msg "setup-tiles.sh versucht die Auflösung beim Kartenaufbau erneut."
fi

# Template passend zur Host-Version wählen (PVE 9 -> Debian 13, sonst Debian 12)
PVE_MAJOR=$(pveversion 2>/dev/null | sed -n 's/.*pve-manager\/\([0-9][0-9]*\).*/\1/p' || true)
if [ -n "$PVE_MAJOR" ] && [ "$PVE_MAJOR" -ge 9 ] 2>/dev/null; then DEBVER=13; else DEBVER=12; fi
HOST_ARCH=$(dpkg --print-architecture)
msg "Lade Debian-${DEBVER}-Vorlage (${HOST_ARCH}) (falls noch nicht vorhanden) – das kann einige Minuten dauern..."
pveam update >/dev/null || fail "pveam update fehlgeschlagen (Netzverbindung/Katalog). Bitte erneut versuchen."
TEMPLATE=$(pveam available --section system | grep "debian-${DEBVER}-standard_.*_${HOST_ARCH}" | awk '{print $2}' | tail -1 || true)
[ -n "$TEMPLATE" ] || fail "Konnte keine Debian-${DEBVER}-Vorlage für Architektur ${HOST_ARCH} finden."
# ACHTUNG Signaturen: "pveam list" nimmt NUR <storage> (kein Volume als
# zweites Argument!), "pvesm path" nimmt genau eine <VOLUME_ID>.
# Daher Existenz über die Ausgaben/Pfade prüfen, nicht über Exit-Codes
# falsch gebauter Aufrufe.
template_present() {
  pveam list local 2>/dev/null | grep -Fq "$TEMPLATE" && return 0
  pvesm list local --content vztmpl 2>/dev/null | grep -Fq "vztmpl/$TEMPLATE" && return 0
  pvesm path "local:vztmpl/$TEMPLATE" >/dev/null 2>&1 && return 0
  return 1
}
if ! template_present; then
  pveam download local "$TEMPLATE" || fail "Template-Download fehlgeschlagen. Bitte Platz auf Storage 'local' und Netzverbindung prüfen."
  # Der Download war erfolgreich (Exit 0) – falls die Listen-Abfragen das
  # Template trotzdem nicht bestaetigen, NICHT hart abbrechen: pct create
  # ist die definitive Pruefung und meldet einen echten Fehler klar.
  template_present || warn "Template '$TEMPLATE' in den Storage-Listen nicht bestaetigt gefunden (Download selbst war erfolgreich). Weiter geht es – scheitert 'pct create', mit 'pveam list local' pruefen, ob 'local' das Template enthaelt."
fi

create_ct() {
  pct create "$CTID" "local:vztmpl/$TEMPLATE" \
    --hostname "$HOSTNAME" \
    --cores 2 \
    --memory 6144 \
    --swap 1024 \
    --rootfs "$STORAGE:32" \
    --net0 "name=eth0,bridge=$BRIDGE,ip=dhcp" \
    --features nesting=1,keyctl=1 \
    --unprivileged 1 \
    --onboot 1
}

msg "Erstelle LXC-Container $CTID ($HOSTNAME)..."
if ! create_ct; then
  # ID evtl. seit der Prüfung anderweitig belegt worden -> einmal mit neuer ID wiederholen
  NEW_ID=$(get_next_id)
  if [ "$NEW_ID" != "$CTID" ] && ! pct status "$CTID" >/dev/null 2>&1; then
    warn "Container-Erstellung mit ID $CTID fehlgeschlagen – versuche es mit freier ID $NEW_ID."
    CTID="$NEW_ID"
    create_ct || fail "pct create fehlgeschlagen (Details oben). Teilweise angelegte Container prüfen: pct list – ggf. 'pct destroy <ID> --force'."
  else
    fail "pct create fehlgeschlagen (Details oben). Teilweise angelegte Container prüfen: pct list – ggf. 'pct destroy $CTID --force'."
  fi
fi

pct start "$CTID" || fail "Container $CTID konnte nicht gestartet werden. Manuell starten mit: pct start $CTID"
msg "Warte, bis der Container bereit ist und eine IPv4-Adresse hat (bis zu ~3 Minuten)..."
# Nicht einfach fest schlafen: langsamere Hosts brauchen länger, schnellere
# würden unnötig warten. Sobald hostname -I eine IPv4-Adresse liefert, geht es weiter.
IP=""
for _ in $(seq 1 90); do
  IP=$(pct exec "$CTID" -- hostname -I 2>/dev/null | grep -Eo '([0-9]{1,3}\.){3}[0-9]{1,3}' | head -1 || true)
  [ -n "$IP" ] && break
  sleep 2
done
[ -n "$IP" ] || fail "Konnte keine IPv4-Adresse für Container $CTID ermitteln (DHCP zu langsam?). Prüfen mit: pct enter $CTID – dann Skript erneut starten (neuer Container) oder manuell fortfahren."
msg "Container-IP: $IP (das Zertifikat wird direkt für diese Adresse ausgestellt)"

msg "Installiere Docker (offizielles Docker-Repository mit Fingerprint-Prüfung)..."
# Hinweis: Single-Quotes hier sind Absicht – Ausführung findet im Container statt.
# shellcheck disable=SC2016
pct exec "$CTID" -- bash -c '
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y ca-certificates curl gnupg git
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
apt-get update -qq
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
' || fail "Docker-Installation im Container fehlgeschlagen (Ausgabe oben)."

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

DB_PASSWORD=$(openssl rand -hex 16)
JWT_SECRET=$(openssl rand -hex 32)
ADMIN_PASSWORD=$(openssl rand -hex 12)

# .env auf dem Host erzeugen und per pct push in den Container bringen -
# zuverlässiger als die Datei über eine stdin-Pipe in pct exec zu schreiben
ENV_TMP=$(mktemp)
cat > "$ENV_TMP" <<EOF
DB_NAME=kataster
DB_USER=kataster
DB_PASSWORD=$DB_PASSWORD
JWT_SECRET=$JWT_SECRET
ADMIN_PASSWORD=$ADMIN_PASSWORD
WEHRNAME=$WEHRNAME
EOF
# Startposition der Karte (leer = Deutschland-Übersicht als Fallback)
[ -n "$WEHR_LAT" ] && echo "WEHR_LAT=$WEHR_LAT" >> "$ENV_TMP"
[ -n "$WEHR_LNG" ] && echo "WEHR_LNG=$WEHR_LNG" >> "$ENV_TMP"
echo "WEHR_VIEW_RADIUS=${RADIUS:-20}" >> "$ENV_TMP"
pct push "$CTID" "$ENV_TMP" /opt/feuerwehr-kataster/.env \
  || fail "Konnte .env nicht in den Container kopieren (/opt/feuerwehr-kataster vorhanden?)."
pct exec "$CTID" -- chmod 600 /opt/feuerwehr-kataster/.env \
  || warn ".env-Rechte konnten nicht auf 600 gesetzt werden – bitte im Container prüfen."
rm -f "$ENV_TMP"
ENV_TMP=""
# Passwort sofort zeigen (nicht erst nach dem langen Kartenaufbau):
msg "Admin-Startpasswort (bitte jetzt notieren, wird am Ende wiederholt): $ADMIN_PASSWORD"

msg "Erzeuge TLS-Zertifikat für $IP..."
pct exec "$CTID" -- bash /opt/feuerwehr-kataster/generate-cert.sh "$IP" \
  || fail "Zertifikat-Erzeugung fehlgeschlagen. Manuell wiederholbar mit: pct exec $CTID -- bash /opt/feuerwehr-kataster/generate-cert.sh $IP"

msg "Starte die Anwendung (Datenbank, Backend, Oberflächen) – der Build kann einige Minuten dauern..."
pct exec "$CTID" -- bash -c "cd /opt/feuerwehr-kataster && docker compose --env-file .env up -d --build postgis backend admin-web einsatz-pwa caddy" \
  || fail "docker compose up fehlgeschlagen. Logs: pct exec $CTID -- bash -c 'cd /opt/feuerwehr-kataster && docker compose logs'"

TILES_STATUS="ok"
msg "Baue automatisch das Kartenmaterial für einen Umkreis von ${RADIUS}km um '$STANDORT'..."
msg "Das dauert je nach Ausschnittgröße 10 bis 30 Minuten. Die App ist in der Zwischenzeit bereits nutzbar,"
msg "nur die Kartenkacheln erscheinen erst danach."
if ! pct exec "$CTID" -- bash /opt/feuerwehr-kataster/setup-tiles.sh "$BUNDESLAND" "$STANDORT" "$RADIUS" "$WEHR_LAT" "$WEHR_LNG"; then
  TILES_STATUS="fehlgeschlagen"
  warn "Der automatische Kartenaufbau ist fehlgeschlagen. Siehe README.md, Abschnitt 'Kartenmaterial', zum manuellen Nachholen. Die Anwendung selbst läuft weiter."
fi

msg "Starte den Kartenserver..."
if pct exec "$CTID" -- bash -c "cd /opt/feuerwehr-kataster && docker compose --env-file .env up -d tileserver"; then
  [ "$TILES_STATUS" = "ok" ] || TILES_STATUS="gestartet, aber ohne Kartenmaterial (siehe oben)"
else
  TILES_STATUS="fehlgeschlagen"
  warn "Kartenserver konnte nicht gestartet werden. Starten nach dem Kartenaufbau mit: docker compose --env-file .env up -d tileserver"
fi

msg "Richte tägliche Speicherplatz-Prüfung ein..."
pct exec "$CTID" -- bash /opt/feuerwehr-kataster/check-disk.sh \
  || warn "Speicherplatz-Prüfung konnte nicht angelegt werden – manuell: bash check-disk.sh"
pct exec "$CTID" -- bash -c "
  command -v crontab >/dev/null 2>&1 || apt-get install -y cron >/dev/null 2>&1
  (crontab -l 2>/dev/null | grep -v check-disk.sh || true; echo '0 6 * * * cd /opt/feuerwehr-kataster && bash check-disk.sh >/dev/null 2>&1') | crontab -
" || warn "Cron-Job für die Speicherplatz-Prüfung konnte nicht eingerichtet werden – bitte manuell prüfen (crontab -e)."

# Echte Gesundheitsprüfung statt blindem "erfolgreich"
DEGRADED=0
msg "Prüfe, ob die Anwendung antwortet..."
HEALTH_OK=0
for _ in $(seq 1 30); do
  if pct exec "$CTID" -- bash -c 'curl -kfsS https://127.0.0.1/api/health >/dev/null 2>&1'; then
    HEALTH_OK=1
    break
  fi
  sleep 2
done
if [ "$HEALTH_OK" -ne 1 ]; then
  DEGRADED=1
  warn "Die Anwendung antwortet nach ~1 Minute nicht auf /api/health."
  warn "Bitte Logs prüfen: pct exec $CTID -- bash -c 'cd /opt/feuerwehr-kataster && docker compose ps && docker compose logs --tail=50'"
fi

echo ""
echo "=================================================================="
echo " $APP wurde installiert."
echo ""
echo "  Container:          $CTID ($HOSTNAME)"
echo "  Adresse:            https://$IP  (Port 443)"
echo "  Admin-Benutzername: admin"
echo "  Admin-Passwort:     $ADMIN_PASSWORD"
echo "  Kartenmaterial:     $TILES_STATUS"
echo ""
if [ "$DEGRADED" -ne 0 ]; then
  echo "  ACHTUNG: Die Gesundheitsprüfung fehlgeschlagen ist (siehe Warnung"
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
echo "  - Update (im Container):  bash /opt/feuerwehr-kataster/update.sh"
echo "=================================================================="

exit "$DEGRADED"
