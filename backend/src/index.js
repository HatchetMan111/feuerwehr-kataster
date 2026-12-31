import express from 'express';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import pool from './db.js';
import { signToken, requireAuth, requireRole, requireAuthFlexible } from './auth.js';
import {
  parseId,
  validatePointBody,
  validateUsername,
  validatePassword,
  validateSettings,
  isValidImageSignature,
  LIMITS,
} from './validation.js';

const UPLOAD_DIR = '/app/uploads';
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Fail-fast: Ohne JWT_SECRET würde jeder Login erst zur Laufzeit mit einer
// kryptischen Fehlermeldung scheitern. Besser mit klarer Meldung direkt beim Start.
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 16) {
  console.error('FEHLER: JWT_SECRET ist nicht gesetzt oder zu kurz (min. 16 Zeichen). Bitte .env prüfen.');
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Caddy leitet X-Forwarded-For weiter, damit req.ip die echte Client-IP ist

// Einheitliche Sicherheits-Header für alle API-Antworten.
// (Die Web-Oberflächen setzen ihre CSP/Header zusätzlich in nginx.)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

// CORS ist bewusst NICHT aktiv: Beide Oberflächen werden über Caddy unter
// derselben Origin ausgeliefert. Eine offene CORS-Freigabe würde nur unnötig
// Zugriffe von fremden Seiten erlauben.

app.use(express.json({ limit: '12mb' })); // genug Spielraum für ein Handyfoto als Base64
// Fotos enthalten personenbezogene Daten (Eigentümer, Telefonnummer) und sind
// deshalb nicht offen erreichbar. <img>-Tags können keine Header mitschicken,
// daher akzeptiert requireAuthFlexible das Token zusätzlich als ?token=...
app.use(
  '/uploads',
  requireAuthFlexible,
  express.static(UPLOAD_DIR, {
    index: false,
    dotfiles: 'deny',
    fallthrough: false,
    setHeaders: (res) => res.setHeader('Cache-Control', 'private, max-age=3600'),
  })
);

// Express 4 fängt Fehler in async-Route-Handlern NICHT ab - ohne diesen Wrapper
// würde die Anfrage bei jedem DB-Fehler einfach ewig hängen, ohne eine Antwort.
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Einfache Brute-Force-Bremse für den Login: zählt nur FEHLGESCHLAGENE Versuche
// pro IP (erfolgreiche Anmeldungen zählen nicht, sonst sperrt man sich bei
// gemeinsamer VPN-IP gegenseitig aus).
const failedLogins = new Map();
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const LOGIN_MAP_MAX_ENTRIES = 5000;

function pruneFailedLogins(now) {
  for (const [ip, entry] of failedLogins) {
    if (now > entry.resetAt) failedLogins.delete(ip);
  }
  // Notbremse gegen unbegrenztes Wachstum (viele verschiedene Client-IPs)
  if (failedLogins.size > LOGIN_MAP_MAX_ENTRIES) {
    const excess = failedLogins.size - LOGIN_MAP_MAX_ENTRIES;
    let removed = 0;
    for (const ip of failedLogins.keys()) {
      failedLogins.delete(ip);
      if (++removed >= excess) break;
    }
  }
}

function loginTooOften(ip) {
  const now = Date.now();
  pruneFailedLogins(now);
  const entry = failedLogins.get(ip);
  if (!entry) return false;
  return entry.count >= LOGIN_MAX_FAILURES;
}

function registerLoginFailure(ip) {
  const now = Date.now();
  const entry = failedLogins.get(ip);
  if (entry && now <= entry.resetAt) {
    entry.count++;
  } else {
    failedLogins.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  }
}

// Vergleichs-Hash, damit ein Login mit unbekanntem Benutzernamen zeitlich
// nicht von einem mit falschem Passwort unterscheidbar ist (User-Enumeration).
const DUMMY_HASH = bcrypt.hashSync('timing-only-dummy-password', 10);

// --- Beim Start: Schema-Ergänzungen, die auch auf bereits laufenden Installationen greifen ---
async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      wehrname TEXT NOT NULL DEFAULT 'Musterwehr',
      overdue_months INTEGER NOT NULL DEFAULT 12,
      CHECK (id = 1)
    )
  `);
  // Migration für Datenbanken, die vor Einführung von overdue_months angelegt wurden
  await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS overdue_months INTEGER NOT NULL DEFAULT 12`);
  // Startposition der Karte (Gerätehaus), gesetzt aus WEHR_LAT / WEHR_LNG / WEHR_VIEW_RADIUS
  await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS home_lat DOUBLE PRECISION`);
  await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS home_lng DOUBLE PRECISION`);
  await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS home_radius INTEGER`);
  await pool.query(`CREATE INDEX IF NOT EXISTS point_history_deleted_idx ON point_history (change_type, changed_at DESC)`);

  // Wichtig: leere Umgebungsvariablen (Number('') wäre 0!) dürfen nicht als
  // Koordinate 0/0 (Null Island) interpretiert werden
  const latRaw = (process.env.WEHR_LAT || '').trim();
  const lngRaw = (process.env.WEHR_LNG || '').trim();
  const homeLat = Number(latRaw);
  const homeLng = Number(lngRaw);
  const radiusRaw = Number(process.env.WEHR_VIEW_RADIUS);
  const homeRadius = Number.isInteger(radiusRaw) && radiusRaw > 0 ? radiusRaw : null;
  const hasHome = latRaw !== '' && lngRaw !== ''
    && Number.isFinite(homeLat) && Number.isFinite(homeLng)
    && Math.abs(homeLat) <= 90 && Math.abs(homeLng) <= 180;

  const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM settings');
  if (rows[0].count === 0) {
    await pool.query(
      `INSERT INTO settings (id, wehrname, home_lat, home_lng, home_radius) VALUES (1, $1, $2, $3, $4)`,
      [process.env.WEHRNAME || 'Musterwehr', hasHome ? homeLat : null, hasHome ? homeLng : null, homeRadius]
    );
  } else if (hasHome) {
    // Bestehende Installationen nachrüsten, solange noch kein Standort hinterlegt ist
    await pool.query(
      `UPDATE settings SET home_lat = $1, home_lng = $2, home_radius = COALESCE($3, home_radius) WHERE id = 1 AND home_lat IS NULL`,
      [homeLat, homeLng, homeRadius]
    );
  }
}

// --- Beim Start: ersten Admin-Nutzer anlegen, falls noch keiner existiert ---
// Kein Standardpasswort: Fehlt ADMIN_PASSWORD bei leerer Nutzertabelle, bricht
// der Start mit klarer Meldung ab, statt ein erratbares Passwort anzulegen.
async function ensureAdminUser() {
  try {
    await ensureSchema();
    const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM users');
    if (rows[0].count === 0) {
      const adminPassword = process.env.ADMIN_PASSWORD || '';
      if (adminPassword.length < LIMITS.passwordMin) {
        console.error(
          'FEHLER: Keine Nutzer vorhanden und ADMIN_PASSWORD fehlt oder ist zu kurz (min. 8 Zeichen). '
          + 'Bitte ADMIN_PASSWORD in der .env setzen und das Backend neu starten. '
          + 'Es wird bewusst kein Standardpasswort angelegt.'
        );
        process.exit(1);
      }
      const hash = await bcrypt.hash(adminPassword, 10);
      await pool.query(
        `INSERT INTO users (username, password_hash, role) VALUES ('admin', $1, 'admin')`,
        [hash]
      );
      console.log('Admin-Nutzer "admin" wurde mit dem Passwort aus ADMIN_PASSWORD angelegt.');
    }
  } catch (err) {
    console.error('Konnte Admin-Nutzer nicht anlegen, versuche es in 3s erneut:', err.message);
    setTimeout(ensureAdminUser, 3000);
  }
}
ensureAdminUser();

// --- Status ---
app.get('/api/health', (req, res) => res.json({ ok: true }));

// --- Anmeldung ---
app.post('/api/auth/login', ah(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    return res.status(400).json({ error: 'Benutzername und Passwort erforderlich.' });
  }
  if (loginTooOften(req.ip)) {
    return res.status(429).json({ error: 'Zu viele fehlgeschlagene Anmeldeversuche. Bitte in 10 Minuten erneut versuchen.' });
  }
  const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [username.trim()]);
  const user = rows[0];
  // Auch ohne Treffer bcrypt rechnen lassen, damit die Antwortzeit keinen
  // Rückschluss auf existierende Benutzernamen zulässt.
  const passwordOk = user
    ? await bcrypt.compare(password, user.password_hash)
    : await bcrypt.compare(password, DUMMY_HASH).then(() => false);
  if (!user || !passwordOk) {
    registerLoginFailure(req.ip);
    return res.status(401).json({ error: 'Benutzername oder Passwort ist falsch.' });
  }
  failedLogins.delete(req.ip); // erfolgreicher Zugang setzt den Zähler zurück
  res.json({ token: signToken(user), role: user.role, username: user.username });
}));

// Eigenes Passwort ändern (erfordert das aktuelle Passwort)
app.post('/api/auth/change-password', requireAuth, ah(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || !currentPassword) {
    return res.status(400).json({ error: 'Bitte das aktuelle Passwort eingeben.' });
  }
  const pwCheck = validatePassword(newPassword, { field: 'Neues Passwort' });
  if (pwCheck.error) return res.status(400).json({ error: pwCheck.error });

  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!rows[0]) return res.status(401).json({ error: 'Benutzerkonto nicht gefunden.' });
  const currentOk = await bcrypt.compare(currentPassword, rows[0].password_hash);
  if (!currentOk) return res.status(400).json({ error: 'Aktuelles Passwort ist falsch.' });
  if (currentPassword === newPassword) {
    return res.status(400).json({ error: 'Das neue Passwort muss sich vom aktuellen unterscheiden.' });
  }

  const hash = await bcrypt.hash(newPassword, 10);
  await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.user.id]);
  res.json({ ok: true });
}));

// Neue Nutzer anlegen (nur Admin)
app.post('/api/users', requireAuth, requireRole('admin'), ah(async (req, res) => {
  const { username: rawUsername, password: rawPassword, role } = req.body || {};
  const usernameCheck = validateUsername(rawUsername);
  if (usernameCheck.error) return res.status(400).json({ error: usernameCheck.error });
  const passwordCheck = validatePassword(rawPassword);
  if (passwordCheck.error) return res.status(400).json({ error: passwordCheck.error });
  if (!['admin', 'gruppenfuehrer'].includes(role)) {
    return res.status(400).json({ error: 'Bitte eine gültige Rolle wählen.' });
  }
  const hash = await bcrypt.hash(passwordCheck.value, 10);
  try {
    await pool.query(
      'INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)',
      [usernameCheck.value, hash, role]
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Benutzername existiert bereits.' });
    }
    throw err;
  }
}));

// --- Einstellungen ---
app.get('/api/settings', requireAuth, ah(async (req, res) => {
  const { rows } = await pool.query('SELECT wehrname, overdue_months, home_lat, home_lng, home_radius FROM settings WHERE id = 1');
  res.json(rows[0] || { wehrname: 'Musterwehr', overdue_months: 12, home_lat: null, home_lng: null, home_radius: null });
}));

app.put('/api/settings', requireAuth, requireRole('admin'), ah(async (req, res) => {
  const check = validateSettings(req.body);
  if (check.error) return res.status(400).json({ error: check.error });
  await pool.query(
    'UPDATE settings SET wehrname = $1, overdue_months = $2 WHERE id = 1',
    [check.value.wehrname, check.value.overdue_months]
  );
  res.json({ ok: true });
}));

// --- Speicherplatz-Status (wird von check-disk.sh per Cron aktualisiert) ---
app.get('/api/system-status', requireAuth, ah(async (req, res) => {
  try {
    const raw = fs.readFileSync('/app/status/disk.json', 'utf-8');
    res.json(JSON.parse(raw));
  } catch {
    res.json({ disk_percent: null, warning: false, checked_at: null });
  }
}));

// --- Kategorien ---
// bewusst auch mit Auth: die App lädt sie nach der Anmeldung, und die Route
// soll konsistent mit den übrigen API-Endpunkten nicht offen im Netz stehen
app.get('/api/categories', requireAuth, ah(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM categories ORDER BY id');
  res.json(rows);
}));

// --- Punkte ---
async function categoryExists(id) {
  const { rows } = await pool.query('SELECT 1 FROM categories WHERE id = $1', [id]);
  return rows.length > 0;
}

function pointColumnsForHistory() {
  return `p.id, p.name, p.category_id, ST_X(p.geom) AS lng, ST_Y(p.geom) AS lat,
          p.capacity_liters, p.accessibility, p.condition_note, p.owner_name,
          p.owner_phone, p.key_deposit_note, p.last_checked, p.photo_url`;
}

app.get('/api/points', requireAuth, ah(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT p.*, ST_X(geom) AS lng, ST_Y(geom) AS lat,
           c.key AS category_key, c.label AS category_label, c.color AS category_color
    FROM points p
    JOIN categories c ON c.id = p.category_id
    ORDER BY p.id
  `);
  res.json(rows);
}));

// Gelöschte Punkte einsehen (Daten bleiben im Verlauf erhalten, auch nach dem Löschen)
app.get('/api/points/deleted', requireAuth, requireRole('admin'), ah(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT h.id AS history_id, h.point_id, h.old_data, h.changed_at, u.username
    FROM point_history h
    LEFT JOIN users u ON u.id = h.changed_by
    WHERE h.change_type = 'deleted'
      AND NOT (COALESCE(h.old_data, '{}'::jsonb) ? 'restored_point_id')
    ORDER BY h.changed_at DESC
  `);
  res.json(rows);
}));

app.post('/api/points', requireAuth, ah(async (req, res) => {
  const check = validatePointBody(req.body);
  if (check.error) return res.status(400).json({ error: check.error, errors: check.errors });
  const b = check.value;

  if (!(await categoryExists(b.category_id))) {
    return res.status(400).json({ error: 'Unbekannte Kategorie.' });
  }

  const { rows } = await pool.query(
    `INSERT INTO points
       (name, category_id, geom, capacity_liters, accessibility, condition_note,
        owner_name, owner_phone, key_deposit_note, last_checked, created_by)
     VALUES
       ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326), $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING id`,
    [b.name, b.category_id, b.lng, b.lat, b.capacity_liters, b.accessibility,
     b.condition_note, b.owner_name, b.owner_phone, b.key_deposit_note,
     b.last_checked, req.user.id]
  );
  await pool.query(
    `INSERT INTO point_history (point_id, changed_by, change_type, new_data)
     VALUES ($1, $2, 'created', $3)`,
    [rows[0].id, req.user.id, JSON.stringify(b)]
  );
  res.status(201).json({ id: rows[0].id });
}));

app.put('/api/points/:id', requireAuth, ah(async (req, res) => {
  const id = parseId(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Ungültige Punkt-ID.' });

  const check = validatePointBody(req.body);
  if (check.error) return res.status(400).json({ error: check.error, errors: check.errors });
  const b = check.value;

  const { rows: old } = await pool.query(
    `SELECT ${pointColumnsForHistory()} FROM points p WHERE p.id = $1`,
    [id]
  );
  if (!old[0]) return res.status(404).json({ error: 'Punkt nicht gefunden.' });

  if (!(await categoryExists(b.category_id))) {
    return res.status(400).json({ error: 'Unbekannte Kategorie.' });
  }

  await pool.query(
    `UPDATE points SET
       name = $1, category_id = $2, geom = ST_SetSRID(ST_MakePoint($3, $4), 4326),
       capacity_liters = $5, accessibility = $6, condition_note = $7,
       owner_name = $8, owner_phone = $9, key_deposit_note = $10,
       last_checked = $11, updated_at = now()
     WHERE id = $12`,
    [b.name, b.category_id, b.lng, b.lat, b.capacity_liters, b.accessibility,
     b.condition_note, b.owner_name, b.owner_phone, b.key_deposit_note,
     b.last_checked, id]
  );
  await pool.query(
    `INSERT INTO point_history (point_id, changed_by, change_type, old_data, new_data)
     VALUES ($1, $2, 'updated', $3, $4)`,
    [id, req.user.id, JSON.stringify(old[0]), JSON.stringify(b)]
  );
  res.json({ ok: true });
}));

// Löschen nur für Admins - Gruppenführer können anlegen/bearbeiten, aber nichts endgültig entfernen
app.delete('/api/points/:id', requireAuth, requireRole('admin'), ah(async (req, res) => {
  const id = parseId(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Ungültige Punkt-ID.' });

  const { rows: old } = await pool.query(
    `SELECT ${pointColumnsForHistory()}, c.label AS category_label
     FROM points p JOIN categories c ON c.id = p.category_id
     WHERE p.id = $1`,
    [id]
  );
  if (!old[0]) return res.status(404).json({ error: 'Punkt nicht gefunden.' });

  await pool.query('DELETE FROM points WHERE id = $1', [id]);
  await pool.query(
    `INSERT INTO point_history (point_id, changed_by, change_type, old_data)
     VALUES ($1, $2, 'deleted', $3)`,
    [id, req.user.id, JSON.stringify(old[0])]
  );

  if (old[0].photo_url) {
    const filePath = path.join(UPLOAD_DIR, path.basename(old[0].photo_url));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }

  res.json({ ok: true });
}));

app.get('/api/points/:id/history', requireAuth, ah(async (req, res) => {
  const id = parseId(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Ungültige Punkt-ID.' });

  const { rows } = await pool.query(
    `SELECT h.id, h.point_id, h.change_type, h.old_data, h.new_data, h.changed_at, u.username
     FROM point_history h
     LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.point_id = $1
     ORDER BY h.changed_at DESC`,
    [id]
  );
  res.json(rows);
}));

// Gelöschten Punkt als neuen Punkt wiederherstellen (Foto muss ggf. neu hochgeladen werden)
app.post('/api/points/deleted/:pointId/restore', requireAuth, requireRole('admin'), ah(async (req, res) => {
  const id = parseId(req.params.pointId);
  if (id == null) return res.status(400).json({ error: 'Ungültige Punkt-ID.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT h.id, h.old_data FROM point_history h
       WHERE h.point_id = $1 AND h.change_type = 'deleted'
         AND NOT (COALESCE(h.old_data, '{}'::jsonb) ? 'restored_point_id')
       ORDER BY h.changed_at DESC LIMIT 1 FOR UPDATE`,
      [id]
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Kein gelöschter (oder bereits wiederhergestellter) Punkt mit dieser ID gefunden.' });
    }
    const d = rows[0].old_data || {};
    const check = validatePointBody({
      ...d,
      name: d.name,
      category_id: d.category_id,
      lat: d.lat,
      lng: d.lng,
    });
    if (check.error) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Gespeicherte Daten sind unvollständig: ${check.error}` });
    }
    const v = check.value;
    if (!(await client.query('SELECT 1 FROM categories WHERE id = $1', [v.category_id])).rows[0]) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Die Kategorie dieses Punktes existiert nicht mehr.' });
    }

    const { rows: created } = await client.query(
      `INSERT INTO points
         (name, category_id, geom, capacity_liters, accessibility, condition_note,
          owner_name, owner_phone, key_deposit_note, last_checked, created_by)
       VALUES
         ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326), $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id`,
      [v.name, v.category_id, v.lng, v.lat, v.capacity_liters, v.accessibility, v.condition_note,
       v.owner_name, v.owner_phone, v.key_deposit_note, v.last_checked, req.user.id]
    );
    const newId = created[0].id;

    await client.query(
      `UPDATE point_history
       SET old_data = COALESCE(old_data, '{}'::jsonb) || jsonb_build_object('restored_point_id', $2::int)
       WHERE id = $1`,
      [rows[0].id, newId]
    );
    await client.query(
      `INSERT INTO point_history (point_id, changed_by, change_type, new_data)
       VALUES ($1, $2, 'restored', $3)`,
      [newId, req.user.id, JSON.stringify(v)]
    );
    await client.query('COMMIT');
    res.status(201).json({ id: newId });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

// --- Foto-Upload ---
const ALLOWED_IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

app.post('/api/points/:id/photo', requireAuth, ah(async (req, res) => {
  const id = parseId(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Ungültige Punkt-ID.' });

  const { photo_base64 } = req.body || {};
  if (typeof photo_base64 !== 'string' || !photo_base64.startsWith('data:')) {
    return res.status(400).json({ error: 'Kein gültiges Bild übermittelt.' });
  }

  const match = photo_base64.match(/^data:(image\/[a-zA-Z]+);base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (!match || !ALLOWED_IMAGE_TYPES[match[1]]) {
    return res.status(400).json({ error: 'Nur JPEG-, PNG- oder WebP-Bilder sind erlaubt.' });
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0) return res.status(400).json({ error: 'Die Bilddatei ist leer.' });
  if (buffer.length > MAX_PHOTO_BYTES) {
    return res.status(413).json({ error: 'Bild ist zu groß (max. 8 MB).' });
  }
  if (!isValidImageSignature(buffer, match[1])) {
    return res.status(400).json({ error: 'Die Datei ist kein gültiges Bild des angegebenen Formats.' });
  }

  const { rows: existing } = await pool.query('SELECT id, photo_url FROM points WHERE id = $1', [id]);
  if (!existing[0]) return res.status(404).json({ error: 'Punkt nicht gefunden.' });

  const ext = ALLOWED_IMAGE_TYPES[match[1]];
  const filename = `${id}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, filename), buffer, { mode: 0o640 });

  // Altes Foto aufräumen, falls vorhanden
  if (existing[0].photo_url) {
    const oldPath = path.join(UPLOAD_DIR, path.basename(existing[0].photo_url));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }

  const photoUrl = `/uploads/${filename}`;
  await pool.query('UPDATE points SET photo_url = $1, updated_at = now() WHERE id = $2', [photoUrl, id]);
  await pool.query(
    `INSERT INTO point_history (point_id, changed_by, change_type, new_data)
     VALUES ($1, $2, 'photo_updated', $3)`,
    [id, req.user.id, JSON.stringify({ photo_url: photoUrl })]
  );

  res.json({ photo_url: photoUrl });
}));

// --- Zentraler Fehlerhandler: DB-/Code-Fehler werden als sauberes JSON ---
// beantwortet statt die Anfrage ewig hängen zu lassen (Express 4 fängt
// async-Fehler ohne den ah()-Wrapper oben ohnehin nicht ab).
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Die Anfrage ist zu groß (max. 12 MB).' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Ungültige Anfrage (fehlerhaftes JSON).' });
  }
  if (err.status === 404 || err.statusCode === 404) {
    return res.status(404).json({ error: 'Nicht gefunden.' });
  }
  console.error(`Fehler bei ${req.method} ${req.originalUrl}:`, err.message);
  res.status(500).json({ error: 'Interner Serverfehler. Bitte erneut versuchen.' });
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Feuerwehr-Kataster Backend läuft auf Port ${PORT}`));
