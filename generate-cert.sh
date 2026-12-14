#!/usr/bin/env bash
# ============================================================
# Feuerwehr-Kataster – Zertifikat erzeugen
#
# Erstellt ein selbstsigniertes TLS-Zertifikat mit der aktuellen
# IP-Adresse als "Subject Alternative Name". Das umgeht Caddys
# automatische Zertifikatsverwaltung komplett, die bei reinen
# IP-Adressen (ohne SNI) zu Problemen führen kann.
#
# Aufruf (im Container, im Projektordner):
#   bash generate-cert.sh [IP-Adresse]
#
# Ohne Angabe wird die erste IPv4-Adresse des Containers ermittelt.
# Erneut ausführen und Caddy neu starten, falls sich die IP-Adresse
# ändert (z.B. nach einem Neustart ohne feste IP-Reservierung).
# ============================================================
set -Eeuo pipefail
cd "$(dirname "$0")"

command -v openssl >/dev/null 2>&1 || { echo "FEHLER: openssl nicht gefunden. Bitte installieren: apt-get install openssl"; exit 1; }

if [ -n "${1:-}" ]; then
  IP="$1"
else
  IP=$(hostname -I 2>/dev/null | grep -Eo '([0-9]{1,3}\.){3}[0-9]{1,3}' | head -1 || true)
fi
[ -n "${IP:-}" ] || { echo "Konnte keine IP-Adresse ermitteln. Bitte manuell angeben: bash generate-cert.sh <IP>"; exit 1; }

# Eingabe validieren, bevor sie ins Zertifikat/Zielkommando kommt
if ! [[ "$IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] && ! [[ "$IP" =~ ^[0-9A-Fa-f:]+$ ]]; then
  echo "FEHLER: '$IP' ist keine gültige IP-Adresse."
  exit 1
fi
if [[ "$IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  IFS='.' read -r o1 o2 o3 o4 <<< "$IP"
  for octet in "$o1" "$o2" "$o3" "$o4"; do
    if [ "$octet" -gt 255 ]; then
      echo "FEHLER: '$IP' ist keine gültige IPv4-Adresse."
      exit 1
    fi
  done
fi

mkdir -p caddy/certs

# Zuerst komplett in einem Temp-Verzeichnis erzeugen (Schlüssel nie kurz
# weltlesbar, funktionierendes Paar wird nicht mitten im Schreiben zerstört),
# dann beide Dateien austauschen.
umask 077
TMPDIR_CERT=$(mktemp -d caddy/certs/.tmp.XXXXXXXX)
trap 'rm -rf "$TMPDIR_CERT"' EXIT

echo "Erzeuge selbstsigniertes Zertifikat für: $IP (gültig 10 Jahre)"
openssl req -x509 -nodes -newkey rsa:2048 \
  -keyout "$TMPDIR_CERT/selfsigned.key" \
  -out "$TMPDIR_CERT/selfsigned.crt" \
  -days 3650 \
  -subj "/CN=Feuerwehr-Kataster" \
  -addext "subjectAltName=IP:${IP},IP:127.0.0.1,DNS:localhost"

chmod 600 "$TMPDIR_CERT/selfsigned.key"
chmod 644 "$TMPDIR_CERT/selfsigned.crt"
mv "$TMPDIR_CERT/selfsigned.key" caddy/certs/selfsigned.key
mv "$TMPDIR_CERT/selfsigned.crt" caddy/certs/selfsigned.crt

echo "Fertig. Zertifikat liegt unter caddy/certs/. Caddy neu starten mit:"
echo "  docker compose --env-file .env up -d --force-recreate caddy"
