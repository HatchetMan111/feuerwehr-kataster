# Drittkomponenten & Lizenzen

Feuerwehr-Kataster steht unter der **MIT-Lizenz** (siehe `LICENSE`). Es werden
folgende Drittkomponenten verwendet bzw. bezogen:

## Mitgelieferte Bibliotheken (im Repo enthalten, lokal ausgeliefert)

| Komponente | Version | Lizenz | Ort |
|---|---|---|---|
| Leaflet | 1.9.4 | BSD-2-Clause (© 2010–2023 Volodymyr Agafonkin, © 2010–2011 CloudMade) | `einsatz-pwa/vendor/leaflet/`, `admin-web/vendor/leaflet/` |

Die vollständige Leaflet-Lizenz liegt jeweils unter `vendor/leaflet/LICENSE`.
Leaflet wird lokal ausgeliefert; es werden **keine** CDNs, externen Fonts,
Analytics- oder Tracking-Dienste geladen.

## Laufzeit-Abhängigkeiten (Backend, npm mit Lockfile gepinnt)

| Paket | Lizenz |
|---|---|
| express | MIT |
| pg | MIT |
| jsonwebtoken | MIT |
| bcryptjs | MIT |

## Container-Images (Digests in `docker-compose.yml` / Dockerfiles gepinnt)

| Image | Lizenz/Hinweis |
|---|---|
| `postgis/postgis:16-3.4` | PostgreSQL License / GNU GPL (PostGIS) |
| `node:20-alpine` | MIT (Node.js), Alpine-Basislizenzen (u. a. musl MIT) |
| `nginx:alpine` | BSD-2-Clause (nginx), Alpine-Basislizenzen |
| `caddy:2-alpine` | Apache-2.0 (Caddy), Alpine-Basislizenzen |
| `overv/openstreetmap-tile-server` | Projekt-Lizenz siehe Upstream-Repository |

## Geodaten & Kartenkacheln

- Kartendaten: © OpenStreetMap-Mitwirkende, verfügbar unter der
  **Open Database License (ODbL)** – https://www.openstreetmap.org/copyright
- Bezug der Rohdaten: Geofabrik GmbH (https://download.geofabrik.de/) –
  Nennung ist in der App als Kartenattribution „© OpenStreetMap-Mitwirkende“
  integriert.
- Die Kartenkacheln werden lokal im Tileserver erzeugt; im laufenden Betrieb
  werden keine Daten an OpenStreetMap/Geofabrik gesendet. Nur beim initialen
  Aufbau des Kartenmaterials (`setup-tiles.sh`) wird die Region einmalig
  heruntergeladen.
- Adressauflösung beim Erstsetup nutzt Nominatim (OpenStreetMap) einmalig zur
  Ermittlung der Koordinaten des Gerätehauses; es werden nur die eingegebenen
  Adressdaten übermittelt.

## Hinweis

Diese Übersicht ist eine technische Zusammenfassung und keine Rechtsberatung.
Bei öffentlichem oder gewerblichem Betrieb die jeweiligen Upstream-Lizenzen
und die DSGVO-/Impressumspflichten prüfen.
