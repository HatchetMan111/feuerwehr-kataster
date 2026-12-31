# Feuerwehr-Kataster

Eine lokal betriebene Kartenanwendung für Feuerwehren: Löschteiche, Zisternen,
Hydranten, Gülle-Gruben und weitere einsatzrelevante Punkte werden mit allen
wichtigen Informationen (Fassungsvermögen, Zugänglichkeit, Eigentümer, letzte
Prüfung, Schlüssel-Depot, Foto) auf einer Karte erfasst – damit dieses Wissen
nicht mit einzelnen Personen verloren geht, sondern für die Wehr über
Generationen erhalten bleibt.

Die Anwendung läuft komplett **lokal auf eurem eigenen Proxmox-Server**, ohne
Cloud-Anbieter, ohne Tracker, ohne externe CDNs. Zugriff ausschließlich über
euer VPN ins Feuerwehr-Netz.

![Vorschaubild der Web-UI von Feuerwehr-Kataster](docs/preview.webp)

> Hinweis: Die Vorschaubilder zeigen fiktive Demo-Daten einer Testinstanz.
> Eine normale Installation startet mit **leerer Punktliste** – es werden keine
> Demo-Punkte angelegt.

<details>
<summary>Mobile Ansicht (Einsatz-PWA)</summary>

![Mobile Ansicht der Einsatz-PWA](docs/preview-mobile.webp)

</details>

<details>
<summary>Verwaltungsoberfläche (Admin-Web)</summary>

![Verwaltungsoberfläche mit Kartendetail](docs/preview-admin.webp)

</details>

## Architektur

- **1 LXC-Container** auf Proxmox (Debian 13 auf PVE 9, Debian 12 auf PVE 8),
  darin per Docker Compose:
  - `postgis` – Datenbank (PostgreSQL + PostGIS)
  - `backend` – API (Node.js/Express), Rechte, Validierung, Änderungshistorie
  - `admin-web` – Verwaltungsoberfläche (unter `/admin/`, volle Bearbeitung,
    Nutzerverwaltung, Papierkorb/Wiederherstellen)
  - `einsatz-pwa` – schlanke Karten-App unter `/`, installierbar auf dem
    Home-Bildschirm, offline-fähig (App-Shell, Punkte, Warteschlange)
  - `tileserver` – lokale Kartenkacheln (keine Anfragen ins offene Internet
    im laufenden Betrieb – nur einmalig beim Einrichten)
  - `caddy` – Reverse Proxy mit selbstsigniertem TLS-Zertifikat, HTTP→HTTPS
    und `/admin`→`/admin/`-Weiterleitung
- Alle Assets werden lokal ausgeliefert (Leaflet 1.9.4 liegt im Repo unter
  `vendor/`); es gibt keine externen CDNs, Fonts oder Tracking-Dienste.

## Kartenmaterial

Das Kartenmaterial wird bei der Installation **automatisch** aufgebaut:
`install.sh` fragt Bundesland, Adresse eures Gerätehauses und einen Umkreis
in km ab, lädt daraufhin selbstständig die passenden OpenStreetMap-Daten
(Geofabrik, mit MD5-Prüfung), schneidet den gewünschten Umkreis zu und
importiert ihn in den Tileserver. Danach läuft alles offline weiter, ohne
weitere Internetzugriffe.

Das übernimmt das Skript `setup-tiles.sh`. Wollt ihr später einen größeren
Umkreis oder einen anderen Standort, einfach im Container erneut ausführen:

```bash
cd /opt/feuerwehr-kataster
bash setup-tiles.sh baden-wuerttemberg "Musterstraße 1, 74821 Musterstadt" 30
docker compose --env-file .env up -d tileserver
```

Hinweis: Dieser Schritt braucht spürbar mehr Arbeitsspeicher und Zeit als der
Rest der Anwendung (deshalb ist der Container standardmäßig mit 6 GB RAM
angelegt; für den reinen Betrieb reichen 2 GB). Bei sehr großen Umkreisen
(>50 km) kann der Import entsprechend länger dauern. Der Import ist
wiederaufnehmbar und prüft die geladenen Daten vor dem Import.

## Installation

Auf dem Proxmox-Host ausführen (nicht in einem Container):

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)"
```

> Sicherheitshinweis: Das führt Code als root auf dem Proxmox-Host aus. Wer
> reproduzierbar installieren will, ersetzt `main` in der URL durch einen
> Release-Tag oder Commit-SHA und setzt zusätzlich
> `FEUERWEHR_KATASTER_REF=<Tag|SHA>`, damit auch der Code im Container von
> derselben Version geladen wird (z. B. `FEUERWEHR_KATASTER_REF=v1.0.0 bash -c "…"`).

Das Skript fragt Container-ID, Hostname, Wehr-Name, Storage (nur Storages mit
genug Platz inkl. Reserve), Netzwerk-Bridge, Bundesland, Standort und Umkreis
ab, wählt ein sicheres Admin-Startpasswort (oder übernimmt dein eigenes, mind.
12 Zeichen), erstellt den LXC-Container automatisch und startet die Anwendung.
Am Ende werden Adresse und Zugangsdaten angezeigt – **bitte das Passwort direkt
nach dem ersten Login ändern** (geht in beiden Oberflächen unter „Mehr“ bzw.
„Mein Konto“).

### Optionen des Installers

```text
--id <VMID>          Container-ID (Standard: nächste freie ID, prüft Container und VMs)
--hostname <name>    Container-Hostname (Standard: feuerwehr-kataster)
--wehrname <name>    Name der Feuerwehr
--storage <name>     Storage (Standard: automatisch nach Platz/Reserve)
--bridge <name>      Netzwerk-Bridge (Standard: vmbr0)
--bundesland <slug>  Geofabrik-Slug (z. B. bayern)
--standort <adresse> Adresse/Ort des Gerätehauses (Kartenmittelpunkt)
--radius <km>        Kartenumkreis (Standard 20, max. 200)
--disk <gb>          Disk-Größe in GB (Standard 32)
--password <pw>      Admin-Startpasswort (mind. 12 Zeichen; sonst zufällig)
--skip-tiles         Kartenmaterial nicht automatisch aufbauen
--non-interactive    Keine Rückfragen (Werte per Optionen/Umgebung)
--update             Bestehenden Container aktualisieren
--status             Status des bestehenden Containers anzeigen
--uninstall          Bestehenden Container entfernen (mit --yes ohne Rückfrage)
--debug              Vollständiger Bash-Trace
--help               Hilfe
```

Der Installer prüft vor dem Anlegen: freie ID (auch gegen VMs), Storage-Platz
mit Reserve (Thin-Pools 25 %, mind. 5 GB, sonst Abbruch), Template-Architektur
passend zum Host, Docker-GPG-Fingerprint, `.env` mit `600`, Healthcheck nach
dem Start. Bei Fehlern gibt es eine Phase, Zeilennummer und Logdatei
(`/tmp/feuerwehr-kataster-install.log`).

### Ressourcen

| Lastprofil | vCPU | RAM | Disk |
|---|---|---|---|
| Betrieb (wenige Nutzer, Karten bereits importiert) | 1–2 | 2048 MB | 16 GB |
| Installation inkl. Kartenimport (Standard) | 2 | 6144 MB | 32 GB |
| Sehr großer Kartenumkreis / viele Fotos | 2–4 | 6144 MB+ | 64 GB+ |

### TLS-Zertifikat

Für die Offline-Funktion (Service Worker) und „Zum Home-Bildschirm hinzufügen“
wird eine HTTPS-Verbindung benötigt. `install.sh` erzeugt dafür automatisch
ein **selbstsigniertes Zertifikat**, das direkt auf die IP-Adresse eures
Containers ausgestellt ist (siehe `generate-cert.sh`). Damit der Browser
keine Warnung mehr anzeigt und die PWA vollständig installierbar ist, muss
dieses Zertifikat einmalig auf den Geräten der Gruppenführer als
vertrauenswürdig hinterlegt werden:

1. Zertifikat aus dem Container holen:
   `pct exec <CTID> -- cat /opt/feuerwehr-kataster/caddy/certs/selfsigned.crt`
2. Auf jedem Gerät (Laptop, Tablet, Handy) importieren und als vertrauenswürdig
   einstufen (Android: Einstellungen → Sicherheit → Zertifikate; iOS: Profil
   installieren und unter „Info zu Zertifikatsvertrauen“ aktivieren).

Ändert sich die IP-Adresse des Containers (z. B. nach einem Neustart ohne
feste IP-Reservierung im Router), muss das Zertifikat neu erzeugt werden:

```bash
cd /opt/feuerwehr-kataster
bash generate-cert.sh          # ermittelt die aktuelle IP automatisch
docker compose --env-file .env up -d --force-recreate caddy
```

Empfehlenswert ist deshalb eine **feste IP-Reservierung** (DHCP-Reservation)
im Router für den Container. Alternativ kann man eine eigene Domain mit
Let's-Encrypt-Zertifikat betreiben (Caddyfile entsprechend anpassen).

### Manuelle Installation (ohne Skript)

Template-Name an die Proxmox-Version anpassen (PVE 8: `debian-12-standard_…`,
PVE 9: `debian-13-standard_…`; aktuelle Namen mit
`pveam available --section system`):

```bash
pct create 201 local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst \
  --hostname feuerwehr-kataster --cores 2 --memory 6144 --swap 1024 \
  --rootfs local-lvm:32 --net0 name=eth0,bridge=vmbr0,ip=dhcp \
  --features nesting=1,keyctl=1 --unprivileged 1 --onboot 1

pct start 201
pct exec 201 -- bash -c '
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y ca-certificates curl gnupg git
install -m 0755 -d /etc/apt/keyrings
curl -fsSL --retry 3 https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
FPR=$(gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc 2>/dev/null | awk -F: "\$1==\"fpr\"{print \$10; exit}")
[ "$FPR" = "9DC858229FC7DD38854AE2D88D81803C0EBFCD88" ] || { echo "Docker-Key-Fingerprint falsch" >&2; exit 1; }
chmod a+r /etc/apt/keyrings/docker.asc
ARCH=$(dpkg --print-architecture)
CODENAME=$(. /etc/os-release && echo "$VERSION_CODENAME")
echo "deb [arch=$ARCH signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $CODENAME stable" > /etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
'
pct exec 201 -- git clone https://github.com/HatchetMan111/feuerwehr-kataster.git /opt/feuerwehr-kataster
```

Dann `.env.example` nach `.env` kopieren, Werte eintragen (mindestens
`DB_PASSWORD`, `JWT_SECRET`, `ADMIN_PASSWORD` mit ≥ 8 Zeichen, `WEHRNAME`),
Rechte setzen (`chmod 600 .env`) und im Container:

```bash
cd /opt/feuerwehr-kataster
bash generate-cert.sh "$(hostname -I | awk '{print $1}')"
docker compose --env-file .env up -d --build
```

## Update

Bequem vom Proxmox-Host:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)" --update --id <CTID>
```

Oder im Container:

```bash
cd /opt/feuerwehr-kataster && bash update.sh
```

`update.sh` holt die neueste Version (nur Fast-Forward; bei lokalen Änderungen
an getrackten Dateien bricht es ohne Überschreiben ab), baut PostGIS, Backend,
beide Web-Oberflächen und Caddy neu und prüft `/api/health`. Läuft der
Tileserver bereits, wird er ohne Datenverlust neu gestartet; `.env`,
Zertifikate, Datenbank, Fotos und Kartenmaterial bleiben erhalten. Gestoppte
Container werden vorher gestartet. Mit `FEUERWEHR_KATASTER_REF=<Tag|SHA>`
lässt sich gezielt eine Version installieren.

## Status & Deinstallation

```bash
# Status (Container, IP, Healthcheck)
bash -c "$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)" --status --id <CTID>

# Entfernen inkl. Datenbank, Fotos und Kartenmaterial (destruktiv!)
bash -c "$(curl -fsSL https://raw.githubusercontent.com/HatchetMan111/feuerwehr-kataster/main/install.sh)" --uninstall --id <CTID> --yes
```

## Produktiv nutzen – Schritt für Schritt

1. **Vorbereiten & Backup:** Vor der Installation einen Snapshot/Backup der
   Proxmox-Konfiguration bzw. der bestehenden CTs/VMs anlegen. Die Installation
   legt einen neuen unprivilegierten LXC-Container an und fasst bestehende
   Container nicht an. Ausreichend freien Storage einplanen (mind. 32 GB
   Disk für den Container; Thin-Pools brauchen 25 % Reserve).
2. **Installieren:** One-Liner oben auf dem Proxmox-Host ausführen und die
   Abfragen beantworten. Bei `--non-interactive` alle Werte per Optionen
   übergeben (siehe `--help`).
3. **Erster Login:** Adresse `https://<CT-IP>` öffnen, Zertifikatswarnung
   einmalig akzeptieren (oder Zertifikat nach Anleitung oben installieren),
   mit Benutzer `admin` und dem angezeigten/gewählten Passwort anmelden.
   **Passwort sofort ändern** (Einsatz-App: „Mehr“ → „Passwort ändern“;
   Admin-Web: „Mein Konto“). Das aktuelle Passwort wird dabei abgefragt.
4. **Nutzer anlegen:** In der Verwaltung (`https://<CT-IP>/admin/`) unten
   „Neuen Nutzer anlegen“: Rolle **Admin** (darf löschen, Nutzer verwalten,
   Einstellungen ändern, Papierkorb) oder **Gruppenführer** (darf Punkte
   anlegen und bearbeiten). Jede Person bekommt einen eigenen Zugang – keine
   Sammelzugänge.
5. **Zertifikat auf Geräten verteilen:** Damit PWA-Installation und Offline
   funktionieren, das selbstsignierte Zertifikat auf den Gruppenführer-Geräten
   als vertrauenswürdig hinterlegen (Abschnitt „TLS-Zertifikat“) und eine
   feste IP im Router reservieren.
6. **Karte prüfen:** Die Karte startet beim Gerätehaus. Erscheinen noch keine
   Kacheln, läuft der Kartenimport noch (Log: `docker compose logs -f
   tileserver`). Kartenausschnitt ändern:
   `bash setup-tiles.sh <bundesland> "<adresse>" <km>` im Container.
7. **Punkte erfassen:** In der Einsatz-App unten rechts auf „+“ tippen, auf
   die Karte tippen, Formular ausfüllen, speichern. In der Verwaltung:
   „Neuen Punkt anlegen“ → Position auf der Karte wählen → Formular. Fotos
   werden automatisch verkleinert und zugriffsgeschützt gespeichert.
8. **Backup & Restore-Test:** Regelmäßige Proxmox-Backups (PBS) des Containers
   einrichten **und** einen Datenbank-Dump an einen zweiten Ort sichern:

   ```bash
   cd /opt/feuerwehr-kataster
   docker compose exec -T postgis pg_dump -U kataster kataster > /root/backup-$(date +%F).sql
   # Restore (in eine leere/laufende DB):
   docker compose exec -T postgis psql -U kataster kataster < /root/backup-YYYY-MM-DD.sql
   ```

   Einmal im Jahr einen Restore in eine Testumgebung durchführen. Fotos liegen
   im Docker-Volume `uploads_data` und werden nur über das Container-Backup
   gesichert.
9. **Updates:** Monatlich oder bei Sicherheitsmeldungen den Update-Befehl
   (Abschnitt „Update“) ausführen; vorher Backup. Danach Login, Karte und eine
   Testsuche prüfen.
10. **Monitoring & Neustart:** Der Container hat `onboot=1` und startet nach
    einem Proxmox-Reboot automatisch. `--status --id <CTID>` zeigt Healthcheck
    und IP. `check-disk.sh` läuft täglich per Cron (6 Uhr) und blendet ab 85 %
    Belegung ein Warnbanner in beiden Oberflächen ein.
11. **Sicherheit:** Die App nur im Feuerwehr-VPN/Intranet erreichbar machen,
    **niemals** Port 443/80 ins öffentliche Internet weiterleiten. Kein
    Standardpasswort vergeben; Admin-Zugänge auf das Nötigste beschränken.
    Fotos und personenbezogene Daten (Eigentümer, Telefonnummern) nur lokal
    speichern. Bei Verlust eines Geräts: Nutzerpasswort ändern.
12. **Deinstallation:** Vorher Backup ziehen, dann `--uninstall --id <CTID>
    --yes` (oder `pct stop <ID>; pct destroy <ID> --purge`). Das entfernt
    Container, Datenbank, Fotos, Kartenmaterial und Zertifikat endgültig.
13. **Rechtliches:** Siehe Abschnitt „Rechtliches“.

## Offline-Funktion der Einsatz-PWA

- Die App-Hülle (HTML/CSS/JS/Leaflet/Icons), zuletzt geladene Punkte,
  Kategorien und Einstellungen werden im Browser gespeichert.
- **Neue Punkte und Bearbeitungen ohne Verbindung** landen in einer lokalen
  Warteschlange (IndexedDB) auf dem Gerät und werden automatisch übertragen,
  sobald wieder Verbindung besteht. Ein Badge zeigt „Offline – gespeicherte
  Daten · N neuer Punkt / Änderung warten“; in der Liste sind wartende
  Einträge mit ⏳ markiert.
- **Fotos werden offline nicht in die Warteschlange übernommen** – der Punkt
  wird gespeichert, das Foto muss nach der Übertragung ergänzt werden
  (Hinweis erscheint beim Speichern).
- Kartenkacheln werden im Rahmen eines begrenzten Caches (600 Kacheln)
  gespeichert; bereits besuchte Bereiche sind offline sichtbar.
- Beim Abmelden werden Token, lokale Caches und die gecachten API-Daten
  gelöscht, damit auf gemeinsam genutzten Geräten keine Daten des vorherigen
  Nutzers zurückbleiben.
- **„Zum Home-Bildschirm hinzufügen“:** Bei Android/Chrome erscheint ein
  Installationshinweis (bei vertrauenswürdigem HTTPS); bei iPhone/Safari über
  „Teilen → Zum Home-Bildschirm“.
- **HTTPS-Voraussetzung:** Service Worker, Installations-Prompt und Offline
  funktionieren nur in einem Secure Context, also über HTTPS mit
  vertrauenswürdigem Zertifikat (oder `localhost`). Im LAN per
  `http://<IP>` gibt es kein Offline; die App leitet HTTP automatisch auf
  HTTPS um. Nach dem Import des Zertifikats auf den Geräten ist HTTPS
  vertrauenswürdig und die PWA vollständig nutzbar.

## Nutzerverwaltung

- Rolle **Admin**: kann Punkte endgültig löschen (Papierkorb mit
  Wiederherstellen), neue Nutzer anlegen, Wehrname/Prüfintervall ändern.
- Rolle **Gruppenführer**: kann Punkte anlegen und bearbeiten, aber nicht
  löschen (schützt vor versehentlichem Datenverlust).
- Passwörter werden mit bcrypt gehasht; Passwortwechsel verlangt das aktuelle
  Passwort. Login hat eine Brute-Force-Bremse (10 Fehlversuche / 10 Minuten
  pro IP).

## Kategorien

Vorbelegt sind: Löschteich, Zisterne, Hydrant, Offenes Gewässer, Güllegrube,
Gefahrenpunkt, Sammelplatz, Sonstiges. Weitere Kategorien können direkt per
SQL ergänzt werden, z. B.:

```sql
INSERT INTO categories (key, label, color, icon)
VALUES ('schwimmbad', 'Privates Schwimmbad', 'teal', 'droplet');
```

Erlaubte Farben für neue Kategorien: `teal` (Wasserquellen), `coral`
(Gefahren), `gray` (Sonstiges) – das steuert die Farbe auf der Karte und die
Filter-Chips. Unbekannte Farben werden immer angezeigt.

## Eigene Daten & Zurücksetzen

Eine frische Installation enthält **keine Demo-Punkte**: Es gibt nur die
vorbelegten Kategorien, die Standard-Einstellungen und den Admin-Zugang.
Eigene Punkte werden direkt in der Einsatz-App („+“) oder in der Verwaltung
(„Neuen Punkt anlegen“) erfasst. Einzelne Punkte löscht ein Admin in der
Verwaltung (Detailpanel → „Löschen“); gelöschte Punkte bleiben im Papierkorb
und können dort wiederhergestellt werden.

Soll die Punktliste komplett zurückgesetzt werden (z. B. nach Demodaten oder
für einen sauberen Neustart), gibt es im Container das Skript `reset-data.sh`:

```bash
cd /opt/feuerwehr-kataster
bash reset-data.sh          # fragt nach Bestätigung ("ja" eingeben)
bash reset-data.sh --yes    # ohne Rückfrage (Automation)
```

Es löscht **alle Punkte, Fotos und den Änderungsverlauf endgültig**.
Kategorien, Benutzer, Einstellungen, Zertifikat und Kartenmaterial bleiben
erhalten. Vorher ein Backup ziehen (siehe „Produktiv nutzen“, Schritt 8).
Einzelne Kategorien lassen sich per SQL ergänzen (siehe Abschnitt
„Kategorien“); Benutzer und Passwörter verwaltet der Admin in der Verwaltung.

## Datenschutz

Auch beim rein lokalen Betrieb bleibt eure Feuerwehr datenschutzrechtlich für
die gespeicherten personenbezogenen Daten (z. B. Ansprechpartner,
Telefonnummern) verantwortlich. Da kein externer Anbieter beteiligt ist,
entfällt ein Auftragsverarbeitungsvertrag. Empfehlenswert: eine kurze interne
Notiz, wer für die Daten verantwortlich ist und wie lange sie aufbewahrt
werden. Fotos sind nur nach Anmeldung abrufbar (`/uploads` ist geschützt).
Es gibt keine Telemetrie, keine Analytics und keine externen Schriftarten.

## Speicherplatz-Überwachung

`check-disk.sh` prüft täglich um 6 Uhr automatisch (per Cron, von `install.sh`
eingerichtet) den belegten Speicherplatz des Containers. Ab 85 % Belegung
erscheint beim nächsten Login ein Warnbanner in beiden Oberflächen. Manuell
prüfen:

```bash
cd /opt/feuerwehr-kataster
bash check-disk.sh
cat status/disk.json
```

## Rechtliches

- **Lizenz:** MIT – siehe [LICENSE](LICENSE). Jede Feuerwehr darf das Projekt
  frei nutzen, anpassen und weitergeben.
- **Drittkomponenten & Datenquellen:** Leaflet 1.9.4 (BSD-2-Clause, lokal
  eingebunden), OpenStreetMap-Daten © OpenStreetMap-Mitwirkende (ODbL),
  Bezug über Geofabrik, Docker-Images und npm-Pakete siehe
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Kartenattribution:** In der Karte ist „© OpenStreetMap-Mitwirkende“
  eingebunden und muss sichtbar bleiben.
- **Datenschutz:** Keine Telemetrie, keine Tracker, keine externen CDNs.
  Personenbezogene Daten bleiben lokal auf eurem Server. Für Löschung/Export
  von Daten: Punkte in der Verwaltung löschen (Verlauf bleibt anonymisiert
  im Archiv) bzw. Datenbank-Dump ziehen; Container vollständig entfernen mit
  `--uninstall`.
- **Betrieb/Haftung:** Die Software wird ohne Gewähr bereitgestellt (MIT).
  Der Betrieb erfolgt eigenverantwortlich; für den Einsatz im Ernstfall sind
  eigene Prüfungen und Backups erforderlich. Für öffentliche/gewerbliche
  Angebote gelten zusätzlich Impressums- und DSGVO-Pflichten (keine
  Rechtsberatung).

## Aufbau & Erweiterung

```text
install.sh              Proxmox-Installer (One-Liner, --update/--status/--uninstall)
update.sh               Update im Container (git pull + docker compose build)
setup-tiles.sh          Kartenmaterial von Geofabrik laden/zuschneiden/importieren
generate-cert.sh        Selbstsigniertes TLS-Zertifikat mit IP als SAN
check-disk.sh           Speicherplatz-Prüfung → status/disk.json
reset-data.sh           Alle Punkte/Fotos/Verlauf löschen (Kategorien/Benutzer bleiben)
docker-compose.yml      Dienste: caddy, postgis, backend, admin-web, einsatz-pwa, tileserver
caddy/Caddyfile         TLS, HTTP→HTTPS, Routen (/api, /uploads, /tiles, /admin, /)
backend/src/index.js    Express-API (Auth, Punkte, Historie, Fotos, Settings)
backend/src/validation.js  Zentrale Eingabe-Prüfung (Single Source of Truth)
backend/test/           Unit-Tests (node --test)
einsatz-pwa/            Einsatz-App (index.html, app.js, style.css, sw, manifest, vendor/leaflet)
admin-web/              Verwaltung (index.html, app.js, style.css, vendor/leaflet)
harness/run.sh          Mock-PVE-Harness für den Installer (60 Checks)
tests/ui/               Playwright-Prüfung + Mock-Server + Demo-Assets
docs/                   Vorschaubilder
```

**Tests & Qualitätsgates:**

```bash
# Backend-Unit-Tests (Validierung, Bildsignaturen …)
cd backend && npm test

# Installer: Syntax, Lint, Mock-Harness (braucht unshare/util-linux)
bash -n install.sh update.sh setup-tiles.sh
shellcheck -S warning install.sh update.sh setup-tiles.sh generate-cert.sh check-disk.sh harness/run.sh
bash harness/run.sh

# UI/PWA/Offline-Checks mit Playwright (Chromium) + Mock-Server; erzeugt Screenshots
python3 tests/ui/check.py
```

**Erweitern:**

- Neue API-Endpunkte: in `backend/src/index.js` mit `ah(...)`-Wrapper
  registrieren, Eingaben über `backend/src/validation.js` prüfen, Fehler als
  `{ error: '…' }` mit passendem Status; Unit-Test in `backend/test/`.
- Neue Kategorie: SQL-Insert in `categories` (siehe oben), keine Code-Änderung
  nötig; Farbe bestimmt Filter-Chip und Markerfarbe.
- Neue Felder am Punkt: Spalte per Migration in `ensureSchema()` ergänzen,
  `validatePointBody`, Insert/Update/History, Formulare und Detailansichten
  in beiden Oberflächen anpassen.
- Neue statische Dateien in der PWA: in `einsatz-pwa/service-worker.js` unter
  `APP_SHELL` aufnehmen und `VERSION` erhöhen (Cache-Name). App-Dateien selbst
  werden network-first ausgeliefert, damit Updates ohne Versionssprung
  ankommen.
- Frontend-Änderungen: keine externen Ressourcen hinzufügen (CSP blockt
  fremde Skripte/Verbindungen); VS Code/Editor-Formatierung nach bestehendem
  Stil.

## Tests & Verifikation

**Lokale Qualitätsgates (2026-12-31, Commit nach diesem Stand):**

- `bash -n` + `shellcheck -S warning`: alle Shell-Scripts sauber.
- Mock-Harness `bash harness/run.sh`: **60/60 bestanden** (One-Liner-Formen
  `$0=--id` und führendes `--`, ID-Kollision mit VM, Auto-ID-Sprung,
  Storage-Reserve, `--skip-tiles`, `--update`/`--status`/`--uninstall`,
  Template-Arch-Filter `amd64`, `.env`-Escaping `$$`, ERR-Trap mit
  Phase/Zeile/Log, Passwortregel).
- Backend `npm test`: **11/11 bestanden** (Punkt-Validierung, Datum,
  Benutzername/Passwort, Settings, Bild-Signaturen).
- Playwright `python3 tests/ui/check.py`: **300/300 bestanden** gegen
  Mock-Server, u. a.:
  - Einsatz-PWA mobil über 320/360/375/390/414/430 px: kein horizontales
    Überlaufen, Eingabefelder ≥ 16 px, Touch-Ziele ≥ 40 px, sichtbare Labels,
    Login-Fehler, Suche, Filter, Detail-Sheet (Telefon/Schlüssel-Depot),
    Formular inkl. Inline-Fehler.
  - Desktop 768/1024/1280/1440/1920 px: kein Überlauf, Navigation,
    `:focus-visible`, Suche.
  - PWA: Manifest/Content-Type/Icons (192, 512, maskable, apple-touch 180),
    viewport-fit=cover, Service Worker aktiv, Offline-Reload mit gecachten
    Punkten, Offline-Deep-Link, Offline-Warteschlange für Anlegen **und**
    Bearbeiten, Sync nach Wiederverbindung ohne Duplikat, keine Uploads/
    Verlaufs-API im Cache.
  - Admin-Web mobil 320/390 px + Desktop 1440 px: `/admin`→`/admin/`,
    Platzierungs-Flow für neue Punkte, Sidebar-Scroll, Labels, Inline-Fehler,
    Detailpanel, Verlauf, gelöschte Punkte, Passwortwechsel mit aktuellem
    Passwort.
  - Screenshots: `docs/preview.webp` (1440×900), `docs/preview-mobile.webp`
    (390×844), `docs/preview-admin.webp` (1440×900) – Demo-Daten fiktiv.

**Live-Test auf ProxSmartHome (2026-12-31, Commit `eee1212`):**

- **Host/Umgebung:** ProxSmartHome, PVE 9.1.1, Debian-13-Template (`amd64`),
  2 vCPU / 6 GB RAM / 16 GB Disk. Storage-Autoauswahl lehnte `local-lvm` wegen
  der 25-%-Thin-Pool-Reserve korrekt ab und wählte `local` (16 GB passten in
  die Reserveprüfung).
- **Installation über den veröffentlichten One-Liner** (exakt wie oben) mit
  `--non-interactive --id 230 --wehrname "Feuerwehr Musterstadt" --bundesland
  bremen --standort "Am Markt 1, 28195 Bremen" --radius 3 --disk 16
  --password …`: **Exit 0**, Zusammenfassung mit `https://10.120.1.240`,
  Admin-Passwort und Kartenmaterial `ok`.
  - `pct config 230`: `hostname: feuerwehr-kataster`, `unprivileged: 1`,
    `onboot: 1`, `features: nesting=1,keyctl=1`,
    `rootfs: local:230/vm-230-disk-0.raw,size=16G`; `.env` mit Rechten `600`.
  - Laufende Dienste: `postgis backend admin-web einsatz-pwa caddy
    tileserver`.
  - Kartenmaterial: Geofabrik Bremen geladen, MD5 OK, 3-km-Ausschnitt
    importiert; Kachel `GET /tiles/13/…png` → 200 `image/png`.
  - HTTP-Checks: `/api/health` 200, `/manifest.webmanifest` 200
    `application/manifest+json`, `/admin` 308 → `/admin/`, `http://` 308 →
    `https://`.
- **UI/Login live per Playwright** (Mobile 390×844 + Desktop 1440×900):
  **20/20** – Login, Punkt über die echte UI angelegt, Liste, Detail mit
  Telefon/Schlüssel-Depot, Änderungsverlauf, Admin-Web inkl.
  `/admin/`-Redirect und Detailpanel, keine JS-/Konsolenfehler. Die
  Vorschaubilder `docs/preview.webp`, `docs/preview-mobile.webp` und
  `docs/preview-admin.webp` stammen aus dieser Live-Instanz (fiktive
  Demo-Punkte).
- **PWA/Offline live über SSH-Tunnel auf `localhost`** (Secure Context):
  **12/12** – Manifest/Content-Type/Icons, CSP-/Security-Header, Service
  Worker registriert und aktiv, Offline-Reload zeigt App-Shell, gecachte
  Punkte und Offline-Banner. Direkt über `https://10.120.1.240` mit
  selbstsigniertem Zertifikat blockiert Chrom den Service Worker
  (`SecurityError: SSL certificate error`) – erwartet, bis das Zertifikat auf
  dem Gerät als vertrauenswürdig installiert ist (siehe „TLS-Zertifikat“).
- **Reboot-Test:** `pct reboot 230` → `/api/health` nach ~6 s wieder 200,
  alle 5 Dienste `running`, `onboot: 1` unverändert.
- **Update-Test:** veröffentlichter One-Liner mit `--update --id 230` →
  **Exit 0**, Healthcheck OK; `.env`- und Zertifikat-Hash unverändert,
  Punktdaten-Hash vorher/nachher identisch, Tileserver blieb „Running“.
- **Hinweis:** Der erste Live-Lauf deckte einen Build-Fehler auf (`nginx.conf`
  war per `.dockerignore` aus dem Build-Kontext ausgeschlossen) → in
  `eee1212` behoben, fehlgeschlagenen Container entfernt und die komplette
  Installation über den veröffentlichten One-Liner erneut durchgeführt.
- Der Test-Container 230 lief zum Abschluss als Demo-Instanz mit fiktiven
  Punkten weiter; Entfernen mit
  `… install.sh --uninstall --id 230 --yes`.

## Bekannte Stolpersteine

| Thema | Ursache | Lösung |
|---|---|---|
| Keine Offline-Funktion / kein Install-Prompt | `http://<IP>` ist kein Secure Context | Zertifikat auf Geräten vertrauen und `https://<IP>` nutzen (oder SSH-Tunnel auf `localhost`) |
| Zertifikatswarnung nach IP-Wechsel | Zertifikat ist auf die alte IP ausgestellt | Feste DHCP-Reservierung; sonst `bash generate-cert.sh` + Caddy neu starten |
| Karte bleibt leer | Kartenimport noch nicht fertig / fehlgeschlagen | `docker compose logs -f tileserver`, `bash setup-tiles.sh …` erneut ausführen |
| Container-Start scheitert (Docker) | Unprivileged LXC braucht Features | `nesting=1,keyctl=1` (setzt der Installer) |
| „Kein Storage hat genug Platz“ | Reserve-Regel (25 % Thin-Pool, 5 GB) | Platz schaffen, `--disk` verringern oder `--storage` explizit prüfen |
| Foto-Upload schlägt fehl | Datei > 8 MB / kein JPEG/PNG/WebP | Anderes Bild wählen (App verkleinert automatisch auf 1600 px) |
| Browser zeigt alte App-Version | Service-Worker-Cache | Seite neu laden; App-Dateien sind network-first, harte Aktualisierung über Browser-Tools |
| Alle Punkte ausgeblendet | Filter-Chips | Oben auf „Alle“ tippen |
| Daten nach Abmelden weg? | Cache wird bewusst beim Logout geleert | Normal – schützt auf gemeinsam genutzten Geräten; nach Login werden Daten neu geladen |

## Lizenz

MIT – siehe `LICENSE`. Jede Feuerwehr darf das Projekt frei nutzen, anpassen
und weitergeben. Drittkomponenten siehe `THIRD_PARTY_NOTICES.md`.
