#!/usr/bin/env bash
# ============================================================
# Feuerwehr-Kataster – automatischer Kartenaufbau
#
# Wird von install.sh automatisch aufgerufen, kann aber auch später
# manuell erneut ausgeführt werden, um den Kartenausschnitt zu ändern:
#
#   bash setup-tiles.sh <bundesland-slug> "<Adresse oder Ort>" <radius_km>
#
# Beispiel:
#   bash setup-tiles.sh baden-wuerttemberg "Musterstraße 1, 74821 Musterstadt" 20
#
# ============================================================
set -Eeuo pipefail

BUNDESLAND="${1:-}"
ADRESSE="${2:-}"
RADIUS_KM="${3:-20}"
# Optional vom Installer voraufgelöste Koordinaten (Parameter 4 und 5) -
# dann entfällt der zweite Nominatim-Aufruf komplett
PRESET_LAT="${4:-}"
PRESET_LON="${5:-}"

fail() { echo "[Kartenaufbau] FEHLER: $1" >&2; exit 1; }

if [ -z "$BUNDESLAND" ] || [ -z "$ADRESSE" ]; then
  echo "Aufruf: bash setup-tiles.sh <bundesland-slug> \"<Adresse>\" [radius_km] [lat] [lon]"
  exit 1
fi

case "$BUNDESLAND" in
  baden-wuerttemberg|bayern|berlin|brandenburg|bremen|hamburg|hessen|\
  mecklenburg-vorpommern|niedersachsen|nordrhein-westfalen|rheinland-pfalz|\
  saarland|sachsen|sachsen-anhalt|schleswig-holstein|thueringen) ;;
  *)
    fail "Unbekanntes Bundesland: '$BUNDESLAND'. Erlaubt sind die Slugs aus dem Installationsmenü (z. B. 'bayern')."
    ;;
esac

if ! [[ "$RADIUS_KM" =~ ^[0-9]+([.][0-9]+)?$ ]] || ! awk -v r="$RADIUS_KM" 'BEGIN{exit !(r>=1 && r<=200)}'; then
  fail "Ungültiger Radius: '$RADIUS_KM'. Bitte eine Zahl zwischen 1 und 200 (km) angeben."
fi

# Langlaufende Schritte mit Lebenszeichen, statt minutenlang stumm zu sein
run_logged() {
  local desc="$1"
  shift
  "$@" &
  local pid=$!
  local start elapsed
  start=$(date +%s)
  while kill -0 "$pid" 2>/dev/null; do
    sleep 30
    if kill -0 "$pid" 2>/dev/null; then
      elapsed=$(( $(date +%s) - start ))
      echo "[Kartenaufbau] $desc läuft noch (seit ${elapsed}s) …"
    fi
  done
  wait "$pid"
}

cd "$(dirname "$0")"
mkdir -p tiles
cd tiles

echo "[Kartenaufbau] Prüfe benötigte Werkzeuge..."
command -v osmium >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y osmium-tool)
command -v osmium >/dev/null 2>&1 || fail "osmium-tool konnte nicht installiert werden. Bitte manuell nachholen: apt-get install osmium-tool"
command -v python3 >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y python3)
command -v python3 >/dev/null 2>&1 || fail "python3 konnte nicht installiert werden. Bitte manuell nachholen: apt-get install python3"

valid_coord() {
  # $1=value $2=min $3=max
  [[ "$1" =~ ^-?[0-9]+([.][0-9]+)?$ ]] && awk -v v="$1" -v lo="$2" -v hi="$3" 'BEGIN{exit !(v>=lo && v<=hi)}'
}

if valid_coord "$PRESET_LAT" -90 90 && valid_coord "$PRESET_LON" -180 180; then
  LAT="$PRESET_LAT"
  LON="$PRESET_LON"
  echo "[Kartenaufbau] Verwende vom Installer übergebene Koordinaten: Breite $LAT, Länge $LON"
else
  echo "[Kartenaufbau] Ermittle Koordinaten für: $ADRESSE"
  ENCODED=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$ADRESSE")
  if ! GEO=$(curl -fsSL --retry 2 --connect-timeout 10 --max-time 30 -H "User-Agent: feuerwehr-kataster-setup (Kontakt: siehe Wehr)" \
    "https://nominatim.openstreetmap.org/search?q=${ENCODED}&format=json&limit=1"); then
    echo "[Kartenaufbau] FEHLER: Adress-Auflösung nicht möglich (kein Internet oder Nominatim nicht erreichbar)."
    echo "               Später erneut versuchen: bash setup-tiles.sh \"$BUNDESLAND\" \"$ADRESSE\" \"$RADIUS_KM\""
    exit 1
  fi

  # Parse-Fehler (z.B. unerwartete Antwort) abfangen, statt mit Traceback abzubrechen
  LAT=$(echo "$GEO" | python3 -c "import json,sys
try:
  d = json.load(sys.stdin)
  print(d[0]['lat'] if d else '')
except Exception:
  print('')")
  LON=$(echo "$GEO" | python3 -c "import json,sys
try:
  d = json.load(sys.stdin)
  print(d[0]['lon'] if d else '')
except Exception:
  print('')")
fi

if ! valid_coord "${LAT:-}" -90 90 || ! valid_coord "${LON:-}" -180 180; then
  echo "[Kartenaufbau] Adresse konnte nicht gefunden werden. Bitte Schreibweise prüfen oder"
  echo "               stattdessen Koordinaten direkt in dieses Skript eintragen."
  exit 1
fi
echo "[Kartenaufbau] Gefunden: Breite $LAT, Länge $LON"

BBOX=$(python3 - "$LAT" "$LON" "$RADIUS_KM" <<'PYEOF'
import sys, math
lat, lon, radius = float(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])
lat = max(-89.0, min(89.0, lat))
dlat = radius / 111.0
dlon = radius / (111.0 * math.cos(math.radians(lat)))
west = max(-180.0, lon - dlon)
east = min(180.0, lon + dlon)
south = max(-90.0, lat - dlat)
north = min(90.0, lat + dlat)
print(f"{west},{south},{east},{north}")
PYEOF
)
echo "[Kartenaufbau] Kartenausschnitt (Bounding Box): $BBOX"

# Bereits importiertes Kartenmaterial einer ANDEREN Region im Tileserver-Volume
# würde sonst mit der neuen Region vermischt. Dann erst Volume leeren (lassen).
IMPORT_MARKER=".imported_bundesland"
if [ -f "$IMPORT_MARKER" ] && [ "$(cat "$IMPORT_MARKER")" != "$BUNDESLAND" ]; then
  fail "Im Tileserver steckt bereits Kartenmaterial für '$(cat "$IMPORT_MARKER")', angefordert ist '$BUNDESLAND'.
       Erst altes Material entfernen:
         docker compose --env-file .env down tileserver
         docker volume rm \$(docker compose --env-file .env ls -q | head -1)_osm_tile_data
       (genauen Volume-Namen mit 'docker volume ls' prüfen), dann erneut ausführen."
fi

REGION_MARKER="region.bundesland"
DOWNLOAD_URL="https://download.geofabrik.de/europe/germany/${BUNDESLAND}-latest.osm.pbf"
if [ -f "region.osm.pbf" ] && [ -f "$REGION_MARKER" ] && [ "$(cat "$REGION_MARKER")" = "$BUNDESLAND" ]; then
  echo "[Kartenaufbau] Bundesland-Datei ($BUNDESLAND) bereits vorhanden und geprüft, überspringe Download."
else
  echo "[Kartenaufbau] Lade Kartendaten für '$BUNDESLAND' von Geofabrik (das kann einige Minuten dauern)..."
  rm -f region.osm.pbf.part
  if ! curl -fL --progress-bar --retry 3 -o region.osm.pbf.part "$DOWNLOAD_URL"; then
    rm -f region.osm.pbf.part
    fail "Download von Geofabrik fehlgeschlagen. Bitte Internetverbindung prüfen und erneut versuchen."
  fi
  # Integrität gegen abgebrochene Downloads prüfen (Geofabrik bietet .md5 an)
  if curl -fsSL --retry 2 "$DOWNLOAD_URL.md5" -o region.osm.pbf.md5 2>/dev/null; then
    awk '{print $1"  region.osm.pbf.part"}' region.osm.pbf.md5 > region.osm.pbf.check
    if ! md5sum -c region.osm.pbf.check >/dev/null; then
      rm -f region.osm.pbf.part
      fail "MD5-Prüfung der geladenen Kartendaten fehlgeschlagen (Download beschädigt). Bitte erneut versuchen."
    fi
    echo "[Kartenaufbau] MD5-Prüfung OK."
  else
    echo "[Kartenaufbau] WARNUNG: Keine MD5-Datei von Geofabrik ladbar – überspringe Prüfung."
  fi
  mv region.osm.pbf.part region.osm.pbf
  printf '%s\n' "$BUNDESLAND" > "$REGION_MARKER"
fi

echo "[Kartenaufbau] Schneide Umkreis von ${RADIUS_KM} km zu..."
rm -f local.osm.pbf
run_logged "osmium extract" osmium extract -b "$BBOX" region.osm.pbf -o local.osm.pbf \
  || fail "osmium konnte den Ausschnitt nicht zuschneiden (siehe Ausgabe oben)."

echo "[Kartenaufbau] Importiere Kartenausschnitt in den Tileserver (kann 10-30 Minuten dauern)..."
cd ..
if ! run_logged "Tileserver-Import" docker compose --env-file .env run --rm tileserver import; then
  fail "Tileserver-Import fehlgeschlagen (siehe Ausgabe oben). Logs: docker compose logs tileserver"
fi
printf '%s\n' "$BUNDESLAND" > "tiles/$IMPORT_MARKER"

echo "[Kartenaufbau] Fertig. Der Kartenserver kann jetzt gestartet werden:"
echo "               docker compose --env-file .env up -d tileserver"
