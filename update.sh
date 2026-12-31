#!/usr/bin/env bash
# ============================================================
# Feuerwehr-Kataster – Update
# Wird IM CONTAINER ausgeführt (z.B. via "pct exec <CTID> -- bash update.sh"
# oder direkt per SSH/Konsole im Container aus /opt/feuerwehr-kataster):
#
#   cd /opt/feuerwehr-kataster && bash update.sh
#
# Optional gepinnte Version: FEUERWEHR_KATASTER_REF=<Tag|Commit-SHA> bash update.sh
# ============================================================
set -Eeuo pipefail
cd "$(dirname "$0")"

fail() { echo "[Update] FEHLER: $1" >&2; exit 1; }

[ -f .env ] || fail "Keine .env im Projektverzeichnis gefunden. Aus dem Projektordner ausführen (cd /opt/feuerwehr-kataster)."

REF="${FEUERWEHR_KATASTER_REF:-}"
if [ -n "$REF" ]; then
  echo "Aktualisiere gezielt auf Ref '$REF'..."
  git fetch --depth 1 origin "$REF" || fail "git fetch für Ref '$REF' fehlgeschlagen (gibt es Tag/Branch/SHA?)."
  if git status --porcelain --untracked-files=no | grep -q .; then
    fail "Es gibt lokale Änderungen an getrackten Dateien. Erst sichern/prüfen mit 'git status' – Update abgebrochen (nichts überschrieben)."
  fi
  TARGET=$(git rev-parse FETCH_HEAD)
  git checkout --detach "$TARGET" || fail "Checkout von $REF fehlgeschlagen."
else
  echo "Hole neueste Version aus dem Repository (Branch main, Fast-Forward)..."
  git fetch origin main || fail "git fetch fehlgeschlagen (Netzverbindung?)."
  if git status --porcelain --untracked-files=no | grep -q .; then
    fail "Es gibt lokale Änderungen an getrackten Dateien (z. B. Caddyfile). Erst sichern/prüfen mit 'git status' – Update abgebrochen (nichts überschrieben, kein Merge)."
  fi
  if git symbolic-ref -q HEAD >/dev/null; then
    git merge --ff-only FETCH_HEAD || fail "Fast-Forward auf den gerade geladenen Stand nicht möglich (lokaler Stand weicht ab). Bitte mit 'git log' prüfen – nichts wurde zusammengeführt."
  else
    # Gepinnte Installation (detached HEAD) auf den aktuellen main-Stand holen
    git checkout -B main FETCH_HEAD || fail "Checkout des main-Stands fehlgeschlagen."
  fi
fi

echo "Baue Container neu und starte die Anwendung..."
# Bewusst NUR die Anwendungs-Dienste: der Tileserver läuft erst nach dem
# Import von Kartenmaterial (setup-tiles.sh) und würde ohne dessen PBF-Datei
# nur crash-loop'en, wenn er hier unabsichtlich mitgestartet wird.
docker compose --env-file .env up -d --force-recreate --build postgis backend admin-web einsatz-pwa caddy \
  || fail "docker compose up fehlgeschlagen. Details: docker compose logs"

# Läuft der Tileserver bereits, neue Konfiguration/Image übernehmen, ohne das
# importierte Kartenmaterial (Named Volume) anzufassen.
if docker compose --env-file .env ps --status running --services 2>/dev/null | grep -qx tileserver; then
  docker compose --env-file .env up -d --no-deps tileserver \
    || echo "[Update] WARNUNG: Tileserver konnte nicht neu gestartet werden – später prüfen: docker compose ps"
fi

echo "Prüfe, ob die Anwendung antwortet..."
HEALTH_OK=0
if command -v curl >/dev/null 2>&1; then
  for _ in $(seq 1 30); do
    if curl -kfsS https://127.0.0.1/api/health >/dev/null 2>&1; then
      HEALTH_OK=1
      break
    fi
    sleep 2
  done
else
  echo "[Update] WARNUNG: curl nicht gefunden – Gesundheitsprüfung übersprungen."
  HEALTH_OK=1
fi

if [ "$HEALTH_OK" -ne 1 ]; then
  fail "Die Anwendung antwortet nach ~1 Minute nicht auf /api/health.
       Logs ansehen mit: docker compose ps && docker compose logs --tail=50 backend caddy"
fi

echo "Update abgeschlossen. Die Anwendung läuft mit der neuesten Version."
echo "Hinweis: Das importierte Kartenmaterial bleibt unverändert erhalten."
