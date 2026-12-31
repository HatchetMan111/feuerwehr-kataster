// Lokaler Mock-Server für UI-/PWA-/Offline-Tests (nur Entwicklung/Test).
// Bildet Caddy + Backend mit fiktiven Demo-Daten nach; keine echten Daten.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const PORT = Number(process.argv[2] || 4173);
const DEMO_TOKEN = 'demo-token';

const FILES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const categories = [
  { id: 1, key: 'loeschteich', label: 'Löschteich', color: 'teal', icon: 'droplet' },
  { id: 2, key: 'zisterne', label: 'Zisterne', color: 'teal', icon: 'droplet' },
  { id: 3, key: 'hydrant', label: 'Hydrant', color: 'teal', icon: 'droplet' },
  { id: 4, key: 'guelle_grube', label: 'Güllegrube', color: 'coral', icon: 'alert' },
  { id: 5, key: 'sammelplatz', label: 'Sammelplatz', color: 'gray', icon: 'dot' },
];

let nextPointId = 6;
const points = [
  {
    id: 1, name: 'Löschteich Amtshof', category_id: 1, lat: 53.0782, lng: 8.7951,
    capacity_liters: 80000, accessibility: 'LKW-tauglich, Saugschlauch 110 mm',
    condition_note: 'Verlandet im Sommer, jährlich prüfen', owner_name: 'Gemeinde Musterstadt',
    owner_phone: '0000 0000000', key_deposit_note: 'Schlüsselrohr am Hoftor',
    last_checked: '2026-09-12', photo_url: '/uploads/demo-photo.png', category_color: 'teal',
    category_label: 'Löschteich', category_key: 'loeschteich',
  },
  {
    id: 2, name: 'Zisterne Bauhof', category_id: 2, lat: 53.0846, lng: 8.8124,
    capacity_liters: 50000, accessibility: 'Befahrbar mit LF', condition_note: '',
    owner_name: 'Stadt Musterstadt', owner_phone: '', key_deposit_note: 'Schlüssel im Depot 1',
    last_checked: '2025-04-03', photo_url: null, category_color: 'teal',
    category_label: 'Zisterne', category_key: 'zisterne',
  },
  {
    id: 3, name: 'Hydrant Schulstraße', category_id: 3, lat: 53.0748, lng: 8.8074,
    capacity_liters: null, accessibility: 'Überflurhydrant, 2 m vom Gehweg',
    condition_note: 'Sichtzeichen fehlt', owner_name: '', owner_phone: '',
    key_deposit_note: '', last_checked: '2026-11-01', photo_url: null, category_color: 'teal',
    category_label: 'Hydrant', category_key: 'hydrant',
  },
  {
    id: 4, name: 'Güllegrube Hof An der Wiese', category_id: 4, lat: 53.0871, lng: 8.7889,
    capacity_liters: 120000, accessibility: 'Nur über Wirtschaftsweg',
    condition_note: 'Abdeckung tragfähig, Vorsicht Gase', owner_name: 'Demo-Landwirtschaft',
    owner_phone: '0000 0000001', key_deposit_note: '', last_checked: '2025-02-15',
    photo_url: null, category_color: 'coral', category_label: 'Güllegrube', category_key: 'guelle_grube',
  },
  {
    id: 5, name: 'Sammelplatz Feuerwehrhaus', category_id: 5, lat: 53.0801, lng: 8.8021,
    capacity_liters: null, accessibility: 'Parkplatz + Zufahrt', condition_note: 'Beschildert',
    owner_name: '', owner_phone: '', key_deposit_note: '', last_checked: '2026-10-20',
    photo_url: null, category_color: 'gray', category_label: 'Sammelplatz', category_key: 'sammelplatz',
  },
];

let settings = {
  wehrname: 'Feuerwehr Musterstadt',
  overdue_months: 12,
  home_lat: 53.0793,
  home_lng: 8.8017,
  home_radius: 10,
};

const history = [];
const deletedPoints = [];
const users = [{ id: 1, username: 'admin', password: 'DemoPasswort123', role: 'admin' }];

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
  });
}

function authed(req, u) {
  if (u.searchParams.get('token') === DEMO_TOKEN) return true;
  return req.headers.authorization === `Bearer ${DEMO_TOKEN}`;
}

function withCategory(p) {
  const c = categories.find((cat) => cat.id === Number(p.category_id));
  return { ...p, category_color: c ? c.color : 'gray', category_label: c ? c.label : 'Unbekannt', category_key: c ? c.key : '' };
}

function serveFile(res, filePath, noCache = false) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Nicht gefunden');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': FILES[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    };
    if (noCache) headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    res.end(data);
  });
}

function serveStatic(req, res, baseDir, pathname, stripPrefix = '') {
  let rel = decodeURIComponent(pathname);
  if (stripPrefix && rel.startsWith(stripPrefix)) rel = rel.slice(stripPrefix.length);
  if (rel === '' || rel === '/') rel = '/index.html';
  const safeRel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(baseDir, safeRel);
  if (!filePath.startsWith(baseDir)) {
    res.writeHead(403); res.end(); return;
  }
  fs.stat(filePath, (err, stat) => {
    if (!err && stat.isFile()) {
      const noCache = ['/index.html', '/service-worker.js', '/manifest.webmanifest'].includes('/' + safeRel.replace(/^\/+/, ''));
      serveFile(res, filePath, noCache);
      return;
    }
    // SPA-Fallback
    serveFile(res, path.join(baseDir, 'index.html'), true);
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = u.pathname;
  const method = req.method;

  // --- Tiles / Demo-Uploads ---
  if (p.startsWith('/tiles/')) {
    serveFile(res, path.join(__dirname, 'tile.png'));
    return;
  }
  if (p.startsWith('/uploads/')) {
    if (!authed(req, u)) { sendJson(res, 401, { error: 'Nicht angemeldet.' }); return; }
    serveFile(res, path.join(__dirname, 'demo-photo.png'));
    return;
  }

  // --- API ---
  if (p === '/api/health') { sendJson(res, 200, { ok: true }); return; }
  if (p === '/api/auth/login' && method === 'POST') {
    const body = await readBody(req);
    const user = users.find((x) => x.username === body.username && x.password === body.password);
    if (!user) { sendJson(res, 401, { error: 'Benutzername oder Passwort ist falsch.' }); return; }
    sendJson(res, 200, { token: DEMO_TOKEN, role: user.role, username: user.username });
    return;
  }
  if (p.startsWith('/api/')) {
    if (!authed(req, u)) { sendJson(res, 401, { error: 'Nicht angemeldet.' }); return; }

    if (p === '/api/settings' && method === 'GET') { sendJson(res, 200, settings); return; }
    if (p === '/api/settings' && method === 'PUT') {
      const body = await readBody(req);
      settings = { ...settings, ...body };
      sendJson(res, 200, { ok: true });
      return;
    }
    if (p === '/api/system-status') { sendJson(res, 200, { disk_percent: 42, warning: false, checked_at: new Date().toISOString() }); return; }
    if (p === '/api/categories') { sendJson(res, 200, categories); return; }
    if (p === '/api/points' && method === 'GET') {
      sendJson(res, 200, points.map(withCategory));
      return;
    }
    if (p === '/api/points' && method === 'POST') {
      const b = await readBody(req);
      const id = nextPointId++;
      const created = {
        id, name: b.name, category_id: Number(b.category_id), lat: Number(b.lat), lng: Number(b.lng),
        capacity_liters: b.capacity_liters ?? null, accessibility: b.accessibility ?? null,
        condition_note: b.condition_note ?? null, owner_name: b.owner_name ?? null,
        owner_phone: b.owner_phone ?? null, key_deposit_note: b.key_deposit_note ?? null,
        last_checked: b.last_checked ?? null, photo_url: null,
      };
      points.push(created);
      history.unshift({ id: history.length + 1, point_id: id, change_type: 'created', old_data: null, new_data: created, changed_at: new Date().toISOString(), username: 'admin' });
      sendJson(res, 201, { id });
      return;
    }
    if (p === '/api/points/deleted' && method === 'GET') {
      sendJson(res, 200, deletedPoints);
      return;
    }
    const restoreMatch = p.match(/^\/api\/points\/deleted\/(\d+)\/restore$/);
    if (restoreMatch && method === 'POST') {
      const idx = deletedPoints.findIndex((d) => String(d.point_id) === restoreMatch[1]);
      if (idx === -1) { sendJson(res, 404, { error: 'Kein gelöschter Punkt gefunden.' }); return; }
      const d = deletedPoints[idx].old_data;
      deletedPoints.splice(idx, 1);
      const id = nextPointId++;
      points.push({ ...d, id });
      history.unshift({ id: history.length + 1, point_id: id, change_type: 'restored', old_data: null, new_data: d, changed_at: new Date().toISOString(), username: 'admin' });
      sendJson(res, 201, { id });
      return;
    }
    const histMatch = p.match(/^\/api\/points\/(\d+)\/history$/);
    if (histMatch && method === 'GET') {
      const id = Number(histMatch[1]);
      const entries = history.filter((h) => h.point_id === id);
      if (!entries.length) {
        entries.push({ id: 9000 + id, point_id: id, change_type: 'created', old_data: null, new_data: null, changed_at: '2026-10-01T09:00:00.000Z', username: 'admin' });
      }
      sendJson(res, 200, entries);
      return;
    }
    const photoMatch = p.match(/^\/api\/points\/(\d+)\/photo$/);
    if (photoMatch && method === 'POST') {
      const body = await readBody(req);
      if (!body.photo_base64 || !body.photo_base64.startsWith('data:image/')) {
        sendJson(res, 400, { error: 'Kein gültiges Bild übermittelt.' });
        return;
      }
      const pt = points.find((x) => x.id === Number(photoMatch[1]));
      if (pt) pt.photo_url = '/uploads/demo-photo.png';
      sendJson(res, 200, { photo_url: '/uploads/demo-photo.png' });
      return;
    }
    const pointMatch = p.match(/^\/api\/points\/(\d+)$/);
    if (pointMatch && method === 'PUT') {
      const id = Number(pointMatch[1]);
      const pt = points.find((x) => x.id === id);
      if (!pt) { sendJson(res, 404, { error: 'Punkt nicht gefunden.' }); return; }
      const b = await readBody(req);
      const old = { ...pt };
      Object.assign(pt, {
        name: b.name, category_id: Number(b.category_id), lat: Number(b.lat), lng: Number(b.lng),
        capacity_liters: b.capacity_liters ?? null, accessibility: b.accessibility ?? null,
        condition_note: b.condition_note ?? null, owner_name: b.owner_name ?? null,
        owner_phone: b.owner_phone ?? null, key_deposit_note: b.key_deposit_note ?? null,
        last_checked: b.last_checked ?? null,
      });
      history.unshift({ id: history.length + 1, point_id: id, change_type: 'updated', old_data: old, new_data: pt, changed_at: new Date().toISOString(), username: 'admin' });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pointMatch && method === 'DELETE') {
      const id = Number(pointMatch[1]);
      const idx = points.findIndex((x) => x.id === id);
      if (idx === -1) { sendJson(res, 404, { error: 'Punkt nicht gefunden.' }); return; }
      const [removed] = points.splice(idx, 1);
      deletedPoints.unshift({ history_id: deletedPoints.length + 1, point_id: id, old_data: removed, changed_at: new Date().toISOString(), username: 'admin' });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (p === '/api/auth/change-password' && method === 'POST') {
      const body = await readBody(req);
      const user = users.find((x) => x.username === 'admin');
      if (body.currentPassword !== user.password) { sendJson(res, 400, { error: 'Aktuelles Passwort ist falsch.' }); return; }
      if (typeof body.newPassword !== 'string' || body.newPassword.length < 8) { sendJson(res, 400, { error: 'Neues Passwort muss mindestens 8 Zeichen haben.' }); return; }
      user.password = body.newPassword;
      sendJson(res, 200, { ok: true });
      return;
    }
    if (p === '/api/users' && method === 'POST') {
      const body = await readBody(req);
      if (!body.username || !body.password || body.password.length < 8) {
        sendJson(res, 400, { error: 'Benutzername und Passwort (mind. 8 Zeichen) erforderlich.' });
        return;
      }
      if (users.some((x) => x.username === body.username)) { sendJson(res, 409, { error: 'Benutzername existiert bereits.' }); return; }
      users.push({ id: users.length + 1, username: body.username, password: body.password, role: body.role || 'gruppenfuehrer' });
      sendJson(res, 201, { ok: true });
      return;
    }
    sendJson(res, 404, { error: 'Nicht gefunden.' });
    return;
  }

  // --- Admin-Web unter /admin/ ---
  if (p === '/admin') {
    res.writeHead(308, { Location: '/admin/' });
    res.end();
    return;
  }
  if (p.startsWith('/admin/')) {
    serveStatic(req, res, path.join(ROOT, 'admin-web'), p, '/admin');
    return;
  }

  // --- Einsatz-PWA unter / ---
  serveStatic(req, res, path.join(ROOT, 'einsatz-pwa'), p);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Mock-Server läuft auf http://127.0.0.1:${PORT}`);
});
