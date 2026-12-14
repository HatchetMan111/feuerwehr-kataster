#!/usr/bin/env bash
# ============================================================
# Feuerwehr-Kataster – Speicherplatz-Prüfung
#
# Prüft den belegten Speicherplatz des Containers und schreibt das
# Ergebnis in status/disk.json. Die Web-Oberflächen lesen diese Datei
# über das Backend aus und zeigen bei Bedarf eine Warnung an.
#
# Wird von install.sh automatisch täglich per Cron eingerichtet.
# Manuell ausführen: bash check-disk.sh
# ============================================================
set -Eeuo pipefail
cd "$(dirname "$0")"
mkdir -p status

WARN_THRESHOLD=85

USED_PERCENT=$(df --output=pcent / | tail -1 | tr -dc '0-9') || USED_PERCENT=""
if ! [[ "$USED_PERCENT" =~ ^[0-9]+$ ]]; then
  echo "FEHLER: Speicherbelegung konnte nicht ermittelt werden (df-Ausgabe unerwartet)." >&2
  exit 1
fi

if [ "$USED_PERCENT" -ge "$WARN_THRESHOLD" ]; then
  WARNING=true
else
  WARNING=false
fi

# Atomar schreiben: Backend liest die Datei parallel und soll nie Halbes sehen
TMP_FILE=$(mktemp status/.disk.json.XXXXXXXX)
printf '{"disk_percent": %s, "warning": %s, "checked_at": "%s"}\n' \
  "$USED_PERCENT" "$WARNING" "$(date -Iseconds)" > "$TMP_FILE"
mv "$TMP_FILE" status/disk.json

echo "Speicherplatz Root-Dateisystem: ${USED_PERCENT}% belegt (Warnschwelle ${WARN_THRESHOLD}%) -> status/disk.json"
