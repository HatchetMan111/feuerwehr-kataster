#!/usr/bin/env bash
# ============================================================
# Feuerwehr-Kataster – Alle Punkte zurücksetzen
#
# Löscht ALLE Punkte, Fotos und den Änderungsverlauf endgültig.
# Kategorien, Benutzer, Einstellungen und Kartenmaterial bleiben erhalten.
# Praktisch z. B. nach Demodaten oder für einen sauberen Neustart.
#
# Aufruf (im Container, im Projektordner):
#   cd /opt/feuerwehr-kataster
#   bash reset-data.sh          # fragt nach Bestätigung ("ja")
#   bash reset-data.sh --yes    # ohne Rückfrage (Automation)
#
# Vorher Backup ziehen! (siehe README, "Produktiv nutzen", Schritt 8)
# ============================================================
set -Eeuo pipefail
cd "$(dirname "$0")"

YES=0
case "${1:-}" in
  --yes|-y) YES=1 ;;
  --help|-h)
    echo "Aufruf: bash reset-data.sh [--yes]"
    echo "Löscht ALLE Punkte, Fotos und den Änderungsverlauf endgültig."
    echo "Kategorien, Benutzer, Einstellungen und Kartenmaterial bleiben erhalten."
    exit 0
    ;;
  "") ;;
  *) echo "Unbekannte Option: $1 (siehe --help)" >&2; exit 1 ;;
esac

fail() { echo "[Reset] FEHLER: $1" >&2; exit 1; }

[ -f .env ] || fail "Keine .env gefunden – im Projektordner (/opt/feuerwehr-kataster) ausführen."
command -v docker >/dev/null 2>&1 || fail "docker nicht gefunden."

if [ "$YES" != "1" ]; then
  echo "ACHTUNG: Dies löscht ALLE Punkte, Fotos und den Änderungsverlauf endgültig."
  echo "Kategorien, Benutzer, Einstellungen und Kartenmaterial bleiben erhalten."
  echo "Vorher Backup ziehen (README, 'Produktiv nutzen', Schritt 8)."
  printf 'Zum Fortfahren "ja" eingeben: '
  read -r ANSWER
  [ "$ANSWER" = "ja" ] || { echo "Abgebrochen – nichts gelöscht."; exit 1; }
fi

echo "[Reset] Lösche Punkte und Änderungsverlauf..."
docker compose --env-file .env exec -T postgis sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
BEGIN;
DELETE FROM point_history;
DELETE FROM points;
COMMIT;
SQL

echo "[Reset] Lösche Fotos..."
docker compose --env-file .env exec -T backend sh -c 'rm -f /app/uploads/*'

echo "[Reset] Fertig: Alle Punkte, Fotos und der Verlauf wurden gelöscht."
echo "         Kategorien, Benutzer, Einstellungen und Kartenmaterial sind unverändert."
