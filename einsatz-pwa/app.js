// ============================================================
// Feuerwehr-Kataster – Einsatz-PWA
// ============================================================

const COLORS = {
  teal:  { marker: '#0F6E56', ring: '#5DCAA5', dark: '#04342C' },
  coral: { marker: '#993C1D', ring: '#E0A088', dark: '#4A1B0C' },
  gray:  { marker: '#5F5E5A', ring: '#C9C7BE', dark: '#2C2C2A' },
  blue:  { marker: '#2F7BC4', ring: '#A8CDEF', dark: '#1C4A73' },
};
const CHIP_COLORS = ['teal', 'coral', 'gray'];
const FIELD_LABELS = {
  name: 'Name',
  category_id: 'Kategorie',
  capacity_liters: 'Fassungsvermögen',
  accessibility: 'Zugänglichkeit',
  condition_note: 'Zustand',
  owner_name: 'Eigentümer',
  owner_phone: 'Telefon',
  key_deposit_note: 'Schlüssel/Zugang',
  last_checked: 'Letzte Prüfung',
};
const HISTORY_LABELS = {
  created: 'Angelegt',
  updated: 'Geändert',
  deleted: 'Gelöscht',
  photo_updated: 'Foto aktualisiert',
  restored: 'Wiederhergestellt',
};

let map, markersLayer;
let categories = [];
let allPoints = [];
let pendingPoints = [];
let activeColors = new Set(CHIP_COLORS);
let initialFitDone = false;
let pendingClickLatLng = null;
let editingPointId = null;
let placementMode = false;
let tempMarker = null;
let homeView = null;
let OVERDUE_MONTHS = 12;
let apiOffline = false;
let syncingPending = false;
let photoPromise = null;
let currentSheetPoint = null;

const $ = (id) => document.getElementById(id);

// --- Hilfsfunktionen für Session/Token ---
const SESSION_KEYS = ['token', 'role', 'username', 'wehrname_cache', 'home_cache', 'settings_cache', 'categories_cache'];
function getToken() { return localStorage.getItem('token'); }
function setSession(token, role, username) {
  localStorage.setItem('token', token);
  localStorage.setItem('role', role);
  localStorage.setItem('username', username);
}
function clearSession() {
  SESSION_KEYS.forEach((key) => localStorage.removeItem(key));
}
function readJson(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function api(path, options = {}) {
  const { authRedirect = true, ...fetchOptions } = options;
  let res;
  try {
    res = await fetch(path, {
      ...fetchOptions,
      headers: {
        'Content-Type': 'application/json',
        ...(getToken() ? { Authorization: 'Bearer ' + getToken() } : {}),
        ...(fetchOptions.headers || {}),
      },
    });
  } catch {
    throw new ApiError('Keine Verbindung zum Server. Bitte Netz prüfen.', 0);
  }
  if (res.status === 401 && authRedirect) {
    clearSession();
    clearApiCache();
    showLogin();
    throw new ApiError('Sitzung abgelaufen – bitte neu anmelden.', 401);
  }
  let body = null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    body = await res.json().catch(() => null);
  }
  if (!res.ok) {
    throw new ApiError((body && body.error) || `Serverfehler (Status ${res.status})`, res.status);
  }
  return body;
}

async function clearApiCache() {
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith('kataster-api')).map((k) => caches.delete(k)));
    }
    if (navigator.serviceWorker && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_API_CACHE' });
    }
  } catch { /* Cache-Bereinigung darf Logout nie blockieren */ }
}

// --- Toast (nicht blockierende Rückmeldung) ---
function showToast(message, type = 'info', duration = 3800) {
  const region = $('toast-region');
  if (!region) return;
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = message;
  region.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 250);
  }, duration);
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

function parseDateLocal(value) {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!m) return null;
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

function isOverdue(point) {
  const checked = parseDateLocal(point.last_checked);
  if (!checked) return true; // noch nie geprüft
  const limit = new Date();
  limit.setMonth(limit.getMonth() - OVERDUE_MONTHS);
  return checked < limit;
}

// ============================================================
// Login
// ============================================================
function showLogin() {
  cancelPlacement();
  closeForm();
  closeSheets();
  $('login-screen').style.display = 'flex';
  $('main-screen').style.display = 'none';
}

function showMain() {
  $('login-screen').style.display = 'none';
  $('main-screen').style.display = 'flex';
  $('wehr-title').textContent = localStorage.getItem('wehrname_cache') || 'Feuerwehr-Kataster';
  const cachedHome = readCachedHome();
  if (cachedHome) homeView = cachedHome;

  initMapIfNeeded();
  updateConnectivityUI();
  (async () => {
    await Promise.allSettled([loadSettings(), loadCategories()]);
    await refreshPending();
    await loadPoints();
  })();
  loadSystemStatus();
}

$('disk-warning-dismiss').addEventListener('click', () => {
  $('disk-warning').classList.remove('show');
  sessionStorage.setItem('disk-warning-dismissed', 'true'); // erscheint bei nächster Anmeldung wieder
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('login-username').value.trim();
  const password = $('login-password').value;
  const errorEl = $('login-error');
  const submit = $('login-submit');
  errorEl.textContent = '';
  if (!username || !password) {
    errorEl.textContent = 'Bitte Benutzername und Passwort eingeben.';
    return;
  }
  submit.disabled = true;
  submit.textContent = 'Melde an …';
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
      authRedirect: false,
    });
    await clearApiCache(); // keine Daten eines vorherigen Nutzers auf dem Gerät halten
    setSession(data.token, data.role, data.username);
    $('login-password').value = '';
    showMain();
  } catch (err) {
    errorEl.textContent = err.status === 0
      ? 'Keine Verbindung zum Server. Bitte Netz prüfen und erneut versuchen.'
      : err.message;
  } finally {
    submit.disabled = false;
    submit.textContent = 'Anmelden';
  }
});

// ============================================================
// Karte
// ============================================================
function readCachedHome() {
  const cached = readJson('home_cache');
  if (!cached) return null;
  const lat = Number(cached.lat);
  const lng = Number(cached.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const radius = Number(cached.radius);
  return { lat, lng, radius: Number.isFinite(radius) && radius > 0 ? radius : null };
}

// Zoomstufe, bei der der konfigurierte Umkreis auf die kleinere
// Bildschirmseite passt (Fallback: feste Stufe fürs Gerätehaus-Umfeld)
function homeZoomFor(view) {
  const radiusKm = view && Number(view.radius) > 0 ? Number(view.radius) : null;
  if (!radiusKm) return 13;
  const minDim = Math.min(window.innerWidth, window.innerHeight);
  const cosLat = Math.cos(Number(view.lat) * Math.PI / 180);
  const z = Math.log2((40075016.686 * cosLat * (minDim / 2)) / (radiusKm * 1000 * 256));
  return Math.max(5, Math.min(15, Math.round(z)));
}

// Erste Ansicht: mit Punkten aufs Punkt-Bild, ohne Punkte zum Gerätehaus
function applyInitialView() {
  if (initialFitDone || !map) return;
  const points = displayPoints();
  if (points.length) {
    initialFitDone = true;
    const bounds = L.latLngBounds(points.map((p) => [p.lat, p.lng]));
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
  } else if (homeView) {
    initialFitDone = true;
    map.setView([homeView.lat, homeView.lng], homeZoomFor(homeView));
  }
}

function initMapIfNeeded() {
  if (map) return;
  map = L.map('map', { zoomControl: true }).setView([51.1657, 10.4515], 6); // Deutschland-Übersicht als Fallback
  // Vom letzten Besuch bekannte Startposition sofort nutzen (auch offline),
  // statt erst mit der Deutschland-Übersicht zu starten. Überschrieben wird
  // das später durch den Punkt-Bildausschnitt, sobald Punkte geladen sind.
  if (homeView) map.setView([homeView.lat, homeView.lng], homeZoomFor(homeView));

  L.tileLayer('/tiles/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© OpenStreetMap-Mitwirkende',
  }).addTo(map);

  markersLayer = L.layerGroup().addTo(map);

  map.on('click', (e) => {
    if (placementMode) {
      pendingClickLatLng = e.latlng;
      placeTempMarker(e.latlng);
      placementMode = false;
      $('placement-banner').classList.remove('show');
      openForm(null); // Formular erscheint erst jetzt, mit bereits gesetzter Position
      return;
    }
    if ($('form-overlay').classList.contains('open')) {
      pendingClickLatLng = e.latlng;
      placeTempMarker(e.latlng);
      $('form-coords').textContent =
        e.latlng.lat.toFixed(5) + ', ' + e.latlng.lng.toFixed(5);
    }
  });
}

function placeTempMarker(latlng) {
  if (tempMarker) map.removeLayer(tempMarker);
  tempMarker = L.marker(latlng, { icon: pinIcon('blue', true), draggable: true }).addTo(map);
  tempMarker.on('dragend', () => {
    const pos = tempMarker.getLatLng();
    pendingClickLatLng = pos;
    $('form-coords').textContent = pos.lat.toFixed(5) + ', ' + pos.lng.toFixed(5);
  });
}

function clearTempMarker() {
  if (tempMarker && map) { map.removeLayer(tempMarker); tempMarker = null; }
}

function pinIcon(colorKey, selected, overdue, pending) {
  const c = COLORS[colorKey] || COLORS.gray;
  const size = selected ? 30 : 22;
  const warningDot = overdue
    ? `<div style="position:absolute; top:-2px; right:-2px; width:10px; height:10px; border-radius:50%;
                   background:#993C1D; border:1.5px solid white;"></div>`
    : '';
  const pendingRing = pending ? 'border:2px dashed #2F7BC4;' : '';
  const html = `
    <div style="position:relative; width:${size}px; height:${size}px;">
      <div style="width:${size}px;height:${size}px;border-radius:50%;
                  background:${pending ? '#9a9992' : c.marker}; border:2px solid ${pending ? '#ffffff' : c.dark};
                  ${pendingRing}
                  display:flex;align-items:center;justify-content:center;
                  box-shadow:0 1px 3px rgba(0,0,0,0.35);">
      </div>
      ${warningDot}
    </div>`;
  return L.divIcon({ html, className: '', iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
}

// ============================================================
// Kategorien / Einstellungen / Daten
// ============================================================
function populateCategorySelect() {
  const select = $('f-category');
  if (!categories.length) {
    select.innerHTML = '<option value="">Keine Kategorien verfügbar</option>';
    return;
  }
  select.innerHTML = categories
    .map((c) => `<option value="${Number(c.id)}">${escapeHtml(c.label)}</option>`)
    .join('');
}

async function loadCategories() {
  try {
    categories = await api('/api/categories');
    localStorage.setItem('categories_cache', JSON.stringify(categories));
  } catch {
    const cached = readJson('categories_cache');
    categories = Array.isArray(cached) ? cached : [];
  }
  populateCategorySelect();
}

function parseHomeFromSettings(s) {
  if (!s || s.home_lat == null || s.home_lng == null || s.home_lat === '' || s.home_lng === '') return null;
  const lat = Number(s.home_lat);
  const lng = Number(s.home_lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const radius = Number(s.home_radius);
  return { lat, lng, radius: Number.isFinite(radius) && radius > 0 ? radius : null };
}

function applySettings(s) {
  if (!s) return;
  if (s.wehrname) {
    $('wehr-title').textContent = s.wehrname;
    localStorage.setItem('wehrname_cache', s.wehrname);
  }
  if (Number(s.overdue_months) > 0) OVERDUE_MONTHS = Number(s.overdue_months);
  const home = parseHomeFromSettings(s);
  if (home) {
    homeView = home;
    localStorage.setItem('home_cache', JSON.stringify(home));
    if (!initialFitDone && map && !displayPoints().length) {
      map.setView([home.lat, home.lng], homeZoomFor(home));
    }
  }
  if (allPoints.length || pendingPoints.length) renderAll();
}

async function loadSettings() {
  try {
    const s = await api('/api/settings');
    localStorage.setItem('settings_cache', JSON.stringify(s));
    applySettings(s);
  } catch {
    const cached = readJson('settings_cache');
    if (cached) applySettings(cached);
  }
}

async function loadSystemStatus() {
  try {
    const s = await api('/api/system-status');
    const banner = $('disk-warning');
    if (s.warning && sessionStorage.getItem('disk-warning-dismissed') !== 'true') {
      $('disk-warning-percent').textContent = s.disk_percent ? ` (${s.disk_percent}% belegt)` : '';
      banner.classList.add('show');
    }
  } catch { /* Status ist optional */ }
}

// --- Offline-Warteschlange in den Anzeigedaten berücksichtigen ---
function normalizePending(item) {
  if (item && item.op) return item;
  // Altes Warteschlangen-Format (flacher Punkt) bleibt übertragbar
  const { localId, ...data } = item || {};
  return { localId, op: 'create', data, queuedAt: Date.now() };
}

function pendingCreateToPoint(item) {
  const c = categories.find((cat) => Number(cat.id) === Number(item.data.category_id));
  return {
    ...item.data,
    id: 'pending-' + item.localId,
    category_label: c ? c.label : 'Unbekannt',
    category_color: c ? c.color : 'gray',
    _pending: true,
    _pendingError: item.error || null,
  };
}

function displayPoints() {
  const updates = new Map();
  const creates = [];
  for (const item of pendingPoints) {
    if (item.op === 'update' && item.pointId != null) updates.set(Number(item.pointId), item);
    else creates.push(pendingCreateToPoint(item));
  }
  const base = allPoints.map((p) => {
    if (!updates.has(p.id)) return p;
    const item = updates.get(p.id);
    return { ...p, ...item.data, _pending: true, _pendingError: item.error || null };
  });
  return [...base, ...creates];
}

function matchesFilter(p) {
  if (!CHIP_COLORS.includes(p.category_color)) return true; // unbekannte Farbe immer zeigen
  return activeColors.has(p.category_color);
}

function setMapLoading(show) {
  const el = $('map-loading');
  if (el) el.hidden = !show;
}

async function loadPoints() {
  setMapLoading(true);
  try {
    allPoints = await api('/api/points');
    apiOffline = false;
  } catch (err) {
    if (err.status === 0) apiOffline = true;
    // Bereits geladene bzw. vom Service Worker gecachte Daten bleiben erhalten
  }
  await refreshPending();
  setMapLoading(false);
  renderAll();
  applyInitialView();
}

function renderAll() {
  renderMarkers();
  renderList();
  updateFilterUI();
  updateConnectivityUI();
}

function renderMarkers() {
  if (!markersLayer) return;
  markersLayer.clearLayers();
  displayPoints()
    .filter((p) => p.id !== editingPointId && matchesFilter(p))
    .forEach((p) => {
      const marker = L.marker([p.lat, p.lng], {
        icon: pinIcon(p.category_color, false, !p._pending && isOverdue(p), p._pending),
        // Während der Platzierung nicht interaktiv: der Kartenklick soll auch
        // dann ankommen, wenn ein bestehender Marker darunter liegt.
        interactive: !placementMode,
      });
      if (p._pending) {
        marker.on('click', () => {
          if (p._pendingError) showToast('Nicht übertragen: ' + p._pendingError, 'error');
          else showToast('Wird übertragen, sobald Verbindung besteht.');
        });
      } else {
        marker.on('click', () => openSheet(p));
      }
      marker.addTo(markersLayer);
    });
}

// ============================================================
// Filter-Chips
// ============================================================
function updateFilterUI() {
  const points = displayPoints();
  const counts = { teal: 0, coral: 0, gray: 0 };
  for (const p of points) {
    if (counts[p.category_color] != null) counts[p.category_color]++;
  }
  document.querySelectorAll('.chip').forEach((chip) => {
    const color = chip.dataset.color;
    if (color === 'all') {
      const allActive = CHIP_COLORS.every((c) => activeColors.has(c));
      chip.classList.toggle('active', allActive);
      chip.setAttribute('aria-pressed', String(allActive));
      return;
    }
    const on = activeColors.has(color);
    chip.classList.toggle('active', on);
    chip.setAttribute('aria-pressed', String(on));
    const countEl = chip.querySelector('.chip-count');
    if (countEl) countEl.textContent = counts[color] ? String(counts[color]) : '';
  });
}

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const color = chip.dataset.color;
    if (color === 'all') {
      activeColors = new Set(CHIP_COLORS);
    } else if (activeColors.has(color)) {
      activeColors.delete(color);
    } else {
      activeColors.add(color);
    }
    renderAll();
    if (activeColors.size === 0) {
      showToast('Alle Kategorien sind ausgeblendet – tippe auf „Alle“, um sie wieder zu sehen.');
    }
  });
});

// ============================================================
// Listenansicht
// ============================================================
$('list-search').addEventListener('input', () => renderList());

function renderList() {
  const container = $('mobile-point-list');
  if (!container) return;
  const q = ($('list-search').value || '').trim().toLowerCase();
  let points = displayPoints().filter(matchesFilter);
  if (q) {
    points = points.filter((p) =>
      ((p.name || '') + ' ' + (p.category_label || '')).toLowerCase().includes(q)
    );
  }

  if (!points.length) {
    const hasAny = displayPoints().length > 0;
    container.innerHTML = hasAny
      ? `<div class="empty-state">
           <h3>Keine Punkte gefunden</h3>
           <p>Passe die Suche oder die Filter oben an.</p>
           <button type="button" class="btn-secondary" id="list-reset">Suche und Filter zurücksetzen</button>
         </div>`
      : `<div class="empty-state">
           <h3>Noch keine Punkte erfasst</h3>
           <p>Nehme Löschteiche, Hydranten und andere Einsatzpunkte direkt auf der Karte auf – damit das Wissen der Wehr erhalten bleibt.</p>
           <button type="button" class="btn-primary" id="list-add-first">Ersten Punkt auf der Karte anlegen</button>
         </div>`;
    const reset = $('list-reset');
    if (reset) reset.addEventListener('click', () => {
      $('list-search').value = '';
      activeColors = new Set(CHIP_COLORS);
      renderAll();
    });
    const addFirst = $('list-add-first');
    if (addFirst) addFirst.addEventListener('click', startPlacement);
    return;
  }

  container.innerHTML = points
    .map((p) => {
      const meta = [
        escapeHtml(p.category_label || ''),
        p.capacity_liters != null ? Number(p.capacity_liters).toLocaleString('de-DE') + ' L' : '',
        p._pending ? 'wird übertragen' : '',
      ].filter(Boolean).join(' · ');
      const badge = p._pending
        ? (p._pendingError
            ? `<span class="pending-badge" title="Übertragung abgelehnt: ${escapeHtml(p._pendingError)}">⚠️</span>`
            : '<span class="pending-badge" title="Wartet auf Übertragung">⏳</span>')
        : (isOverdue(p) ? '<span class="overdue-badge" title="Prüfung überfällig">⚠️</span>' : '');
      return `
        <div class="mobile-point-row ${p._pending ? 'pending' : ''}" data-id="${escapeHtml(String(p.id))}"
             ${p._pending ? '' : 'role="button" tabindex="0"'}>
          <span class="dot ${escapeHtml(p.category_color || 'gray')}"></span>
          <div class="info">
            <div class="name">${escapeHtml(p.name)}</div>
            <div class="meta">${meta}</div>
          </div>
          ${badge}
        </div>`;
    })
    .join('');

  container.querySelectorAll('.mobile-point-row').forEach((row) => {
    const id = row.dataset.id;
    const point = displayPoints().find((p) => String(p.id) === id);
    if (!point) return;
    if (point._pending) {
      const showPendingInfo = () => {
        if (point._pendingError) showToast('Nicht übertragen: ' + point._pendingError, 'error');
        else showToast('Wird übertragen, sobald Verbindung besteht.');
      };
      row.addEventListener('click', showPendingInfo);
      return;
    }
    row.addEventListener('click', () => jumpToPoint(point));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        jumpToPoint(point);
      }
    });
  });
}

// ============================================================
// Sprung zu einem Punkt (aus Liste): Detailkarte öffnen und Karte so
// verschieben, dass der Marker nicht unter der Detailkarte verschwindet
// ============================================================
function jumpToPoint(point, zoom = 17) {
  switchView('map');
  if (map) map.invalidateSize(); // Karte kam evtl. gerade aus display:none
  openSheet(point);
  panMarkerIntoView(point, zoom);
}

function panMarkerIntoView(latlng, zoom) {
  if (!map) return;
  const sheetEl = $('sheet');
  if (!sheetEl.classList.contains('open')) return;
  // Gemessen wird am Karten-Container (nicht am Fenster): die Karte liegt
  // unter Topbar/Chips bzw. neben dem Seitenpanel, ihr Zentrum ist also
  // nicht die Fenstermitte.
  const mapRect = $('map').getBoundingClientRect();
  const desktop = window.matchMedia('(min-width: 900px)').matches;
  const target = map.project(latlng, zoom);
  let adjusted = target;
  if (desktop) {
    // Detailkarte liegt rechts als Seitenpanel -> Marker links davon halten
    const wantX = mapRect.width - Math.min(sheetEl.offsetWidth, 420) - 16 - 24;
    const delta = wantX - mapRect.width / 2;
    adjusted = target.subtract([delta, 0]);
  } else {
    // Detailkarte liegt unten -> Marker oberhalb des Sheets halten
    const height = Math.min(sheetEl.offsetHeight, window.innerHeight * 0.6);
    const wantY = mapRect.height - height - 24;
    const delta = wantY - mapRect.height / 2;
    adjusted = target.subtract([0, delta]);
  }
  map.setView(map.unproject(adjusted, zoom), zoom);
}

// ============================================================
// Ansichtswechsel (Karte / Liste / Mehr)
// ============================================================
function switchView(view) {
  if (view !== 'map') {
    cancelPlacement();
  }
  closeSheets();
  closeForm();

  document.querySelectorAll('.nav-btn').forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  $('view-map').classList.toggle('active', view === 'map');
  $('view-list').classList.toggle('active', view === 'list');
  $('view-settings').classList.toggle('active', view === 'settings');
  $('filters').hidden = view === 'settings';

  if (view === 'list') {
    renderList();
  } else if (view === 'settings') {
    loadSettingsView();
  } else if (map) {
    // Leaflet braucht nach dem Wiedereinblenden einen Hinweis zur tatsächlichen Größe
    setTimeout(() => map.invalidateSize(), 50);
  }
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

function closeSheets() {
  $('sheet').classList.remove('open');
  $('history-overlay').classList.remove('open');
  $('photo-lightbox').classList.remove('open');
}

// ============================================================
// Detail-Sheet
// ============================================================
function openSheet(p) {
  if ($('form-overlay').classList.contains('open')) {
    closeForm();
  }
  currentSheetPoint = p;
  $('sheet-title').textContent = p.name;
  $('sheet-subtitle').textContent =
    (p.category_label || '') + (p.capacity_liters != null ? ' · ca. ' + Number(p.capacity_liters).toLocaleString('de-DE') + ' Liter' : '');
  $('sheet-access').textContent = p.accessibility || '–';
  $('sheet-condition').textContent = p.condition_note || '–';
  $('sheet-owner').textContent = p.owner_name || '–';
  const phoneEl = $('sheet-phone');
  if (p.owner_phone) {
    phoneEl.textContent = p.owner_phone;
    const dial = String(p.owner_phone).replace(/[^\d+]/g, '');
    if (dial) phoneEl.href = 'tel:' + dial;
    else phoneEl.removeAttribute('href');
  } else {
    phoneEl.textContent = '–';
    phoneEl.removeAttribute('href');
  }
  $('sheet-key').textContent = p.key_deposit_note || '–';
  $('sheet-checked').textContent = p.last_checked
    ? new Date(p.last_checked).toLocaleDateString('de-DE')
    : '–';

  const photoEl = $('sheet-photo');
  photoEl.onerror = () => { photoEl.style.display = 'none'; };
  if (p.photo_url) {
    // Fotos sind geschützt (siehe Backend /uploads) - <img> kann keine Header
    // senden, daher geht das Token als URL-Parameter mit
    photoEl.src = p.photo_url + '?token=' + encodeURIComponent(getToken());
    photoEl.style.display = 'block';
  } else {
    photoEl.style.display = 'none';
    photoEl.removeAttribute('src');
  }

  $('sheet-overdue-warning').style.display = isOverdue(p) ? 'block' : 'none';
  $('sheet-edit').style.display = p._pending ? 'none' : '';
  $('sheet-history').style.display = p._pending ? 'none' : '';
  $('sheet-route').style.display = p._pending ? 'none' : '';

  $('sheet').classList.add('open');
  $('sheet').scrollTop = 0;
}

$('sheet-close').addEventListener('click', () => {
  $('sheet').classList.remove('open');
});

$('sheet-photo').addEventListener('click', () => {
  const src = $('sheet-photo').src;
  if (!src) return;
  $('photo-lightbox-img').src = src;
  $('photo-lightbox').classList.add('open');
});
$('photo-lightbox-close').addEventListener('click', () => {
  $('photo-lightbox').classList.remove('open');
});
$('photo-lightbox').addEventListener('click', (e) => {
  if (e.target.id === 'photo-lightbox') $('photo-lightbox').classList.remove('open');
});

async function copyCoordinates(point) {
  const text = `${Number(point.lat).toFixed(6)}, ${Number(point.lng).toFixed(6)}`;
  try {
    await navigator.clipboard.writeText(text);
    showToast('Koordinaten kopiert: ' + text, 'success');
  } catch {
    // Fallback für HTTP/ältere Browser ohne Clipboard-API
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast('Koordinaten kopiert: ' + text, 'success');
    } catch {
      showToast('Koordinaten: ' + text);
    }
    ta.remove();
  }
}

$('sheet-route').addEventListener('click', () => {
  if (!currentSheetPoint) return;
  const p = currentSheetPoint;
  const isTouch = navigator.maxTouchPoints > 0;
  if (isTouch) {
    // Öffnet die installierte Karten-App des Geräts – kein externer Aufruf im Browser
    window.location.href = `geo:${p.lat},${p.lng}?q=${p.lat},${p.lng}(${encodeURIComponent(p.name || 'Ziel')})`;
    showToast('Falls keine Karten-App installiert ist: Koordinaten stehen in der Detailansicht.');
  } else {
    copyCoordinates(p);
  }
});

$('sheet-edit').addEventListener('click', () => {
  if (!currentSheetPoint) return;
  const point = currentSheetPoint;
  $('sheet').classList.remove('open');
  openForm(point);
  // Karte auf den Punkt zentrieren, damit der Marker sichtbar bleibt
  if (map) map.setView([point.lat, point.lng], Math.max(map.getZoom(), 16));
});

// ============================================================
// Änderungsverlauf
// ============================================================
function summarizeHistory(e) {
  if (e.change_type === 'updated' && e.old_data && e.new_data) {
    const changed = [];
    for (const key of Object.keys(FIELD_LABELS)) {
      const before = e.old_data[key] ?? null;
      const after = e.new_data[key] ?? null;
      if (String(before) !== String(after)) changed.push(FIELD_LABELS[key]);
    }
    if (e.old_data.lat !== e.new_data.lat || e.old_data.lng !== e.new_data.lng) changed.push('Position');
    if (changed.length) return 'Geändert: ' + [...new Set(changed)].join(', ');
  }
  if (e.change_type === 'restored' && e.new_data?.name) return escapeHtml(e.new_data.name);
  return '';
}

async function loadHistory() {
  if (!currentSheetPoint) return;
  const listEl = $('history-list');
  listEl.innerHTML = '<p class="hint">Lade Verlauf …</p>';
  try {
    const entries = await api(`/api/points/${currentSheetPoint.id}/history`);
    if (!entries.length) {
      listEl.innerHTML = '<p class="hint">Noch keine Einträge vorhanden.</p>';
      return;
    }
    listEl.innerHTML = entries
      .map((e) => {
        const when = new Date(e.changed_at).toLocaleString('de-DE');
        const who = e.username ? escapeHtml(e.username) : 'Unbekannt';
        const label = escapeHtml(HISTORY_LABELS[e.change_type] || e.change_type);
        const summary = summarizeHistory(e);
        return `
          <div class="history-entry">
            <div class="type">${label}</div>
            <div class="meta">${when} · ${who}</div>
            ${summary ? `<div class="detail">${summary}</div>` : ''}
          </div>`;
      })
      .join('');
  } catch (err) {
    listEl.innerHTML = `<p class="hint">Verlauf konnte nicht geladen werden${err.status === 0 ? ' (keine Verbindung)' : ''}.</p>
      <button type="button" class="btn-secondary" id="history-retry">Erneut versuchen</button>`;
    const retry = $('history-retry');
    if (retry) retry.addEventListener('click', loadHistory);
  }
}

$('sheet-history').addEventListener('click', () => {
  if (!currentSheetPoint) return;
  $('history-overlay').classList.add('open');
  loadHistory();
});

$('history-close').addEventListener('click', () => {
  $('history-overlay').classList.remove('open');
});

// ============================================================
// Formular: Punkt anlegen / bearbeiten
// ============================================================
function openForm(point) {
  editingPointId = point ? point.id : null;
  if (point) {
    pendingClickLatLng = { lat: point.lat, lng: point.lng };
    renderMarkers(); // blendet den bearbeiteten Punkt automatisch aus (editingPointId ist bereits gesetzt)
    placeTempMarker([point.lat, point.lng]);
  }
  // Wenn kein "point" übergeben wurde, bleibt eine bereits im Platzierungsschritt
  // gesetzte pendingClickLatLng erhalten statt überschrieben zu werden.

  $('form-title').textContent = point ? 'Punkt bearbeiten' : 'Neuen Punkt anlegen';
  $('form-coords').textContent = pendingClickLatLng
    ? pendingClickLatLng.lat.toFixed(5) + ', ' + pendingClickLatLng.lng.toFixed(5)
    : '– auf die Karte tippen –';
  $('form-error').textContent = '';
  $('form-save').disabled = false;
  $('form-save').textContent = 'Speichern';

  $('f-name').value = point?.name || '';
  populateCategorySelect();
  $('f-category').value = String(point?.category_id ?? (categories[0]?.id ?? ''));
  $('f-capacity').value = point?.capacity_liters ?? '';
  $('f-access').value = point?.accessibility || '';
  $('f-condition').value = point?.condition_note || '';
  $('f-owner').value = point?.owner_name || '';
  $('f-phone').value = point?.owner_phone || '';
  $('f-key').value = point?.key_deposit_note || '';
  $('f-checked').value = point?.last_checked ? String(point.last_checked).substring(0, 10) : '';

  $('f-photo').value = '';
  photoPromise = null;
  const preview = $('f-photo-preview');
  preview.onerror = () => { preview.style.display = 'none'; };
  if (point?.photo_url) {
    preview.src = point.photo_url + '?token=' + encodeURIComponent(getToken());
    preview.style.display = 'block';
  } else {
    preview.style.display = 'none';
    preview.removeAttribute('src');
  }

  $('form-overlay').classList.add('open');
  $('point-form').scrollTop = 0;
}

function closeForm() {
  const overlay = $('form-overlay');
  if (!overlay) return;
  overlay.classList.remove('open');
  clearTempMarker();
  editingPointId = null;
  pendingClickLatLng = null;
  placementMode = false;
  $('placement-banner').classList.remove('show');
  renderMarkers();
}

function resizeImageToDataUrl(file, maxDim = 1600, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Bild konnte nicht gelesen werden.'));
    };
    img.src = url;
  });
}

$('f-photo').addEventListener('change', () => {
  const file = $('f-photo').files[0];
  const preview = $('f-photo-preview');
  if (!file) {
    photoPromise = null;
    return;
  }
  photoPromise = resizeImageToDataUrl(file)
    .then((dataUrl) => {
      preview.src = dataUrl;
      preview.style.display = 'block';
      return dataUrl;
    })
    .catch(() => {
      // Fehler hier einmal melden und die Warteschlange leeren - beim Speichern
      // auf das abgelehnte Bild warten zu wollen, würde sonst eine zweite,
      // verwirrende Fehlermeldung beim Foto-Upload auslösen.
      showToast('Foto konnte nicht gelesen werden – bitte ein anderes wählen.', 'error');
      photoPromise = null;
      $('f-photo').value = '';
    });
});

function startPlacement() {
  switchView('map');
  placementMode = true;
  editingPointId = null;
  pendingClickLatLng = null;
  clearTempMarker();
  $('placement-banner').classList.add('show');
  renderMarkers();
}

function cancelPlacement() {
  placementMode = false;
  const banner = $('placement-banner');
  if (banner) banner.classList.remove('show');
  if (markersLayer) renderMarkers();
}

$('fab-add').addEventListener('click', startPlacement);
$('placement-cancel').addEventListener('click', cancelPlacement);
$('form-cancel').addEventListener('click', closeForm);

async function uploadPhotoIfAny(pointId, photoFile) {
  if (!photoFile) return;
  try {
    const base64 = photoPromise ? await photoPromise : null; // wartet auf die fertige Verkleinerung
    if (!base64) return; // Bild konnte vorher nicht gelesen werden (Fehler wurde bereits gemeldet)
    await api(`/api/points/${pointId}/photo`, { method: 'POST', body: JSON.stringify({ photo_base64: base64 }) });
  } catch (err) {
    showToast('Punkt gespeichert, aber Foto-Upload fehlgeschlagen: ' + (err?.message || 'Unbekannter Fehler'), 'error', 6000);
  }
}

$('point-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('form-error');
  const saveBtn = $('form-save');
  if (saveBtn.disabled) return;
  errorEl.textContent = '';

  if (!pendingClickLatLng) {
    errorEl.textContent = 'Bitte zuerst eine Position auf der Karte wählen.';
    return;
  }
  const name = $('f-name').value.trim();
  if (!name) {
    errorEl.textContent = 'Bitte einen Namen angeben.';
    $('f-name').focus();
    return;
  }
  const categoryValue = $('f-category').value;
  if (!categoryValue) {
    errorEl.textContent = 'Bitte eine Kategorie wählen. Bitte Seite neu laden, falls keine Kategorien geladen werden konnten.';
    return;
  }
  const capacityRaw = $('f-capacity').value.trim();
  let capacity = null;
  if (capacityRaw !== '') {
    const n = Number(capacityRaw);
    if (!Number.isInteger(n) || n < 0) {
      errorEl.textContent = 'Fassungsvermögen muss eine ganze Zahl ≥ 0 sein.';
      $('f-capacity').focus();
      return;
    }
    capacity = n;
  }

  const payload = {
    name,
    category_id: Number(categoryValue),
    lat: pendingClickLatLng.lat,
    lng: pendingClickLatLng.lng,
    capacity_liters: capacity,
    accessibility: $('f-access').value.trim() || null,
    condition_note: $('f-condition').value.trim() || null,
    owner_name: $('f-owner').value.trim() || null,
    owner_phone: $('f-phone').value.trim() || null,
    key_deposit_note: $('f-key').value.trim() || null,
    last_checked: $('f-checked').value || null,
  };
  const photoFile = $('f-photo').files[0];
  const wasEditing = editingPointId;

  saveBtn.disabled = true;
  saveBtn.textContent = 'Speichere …';
  try {
    if (!navigator.onLine) {
      throw new ApiError('offline', 0);
    }
    if (editingPointId) {
      await api('/api/points/' + editingPointId, { method: 'PUT', body: JSON.stringify(payload) });
      await uploadPhotoIfAny(editingPointId, photoFile);
      showToast('Änderungen gespeichert.', 'success');
    } else {
      const created = await api('/api/points', { method: 'POST', body: JSON.stringify(payload) });
      await uploadPhotoIfAny(created.id, photoFile);
      showToast('Punkt gespeichert.', 'success');
    }
    closeForm();
    await loadPoints();
  } catch (err) {
    if (err.status === 0 || !navigator.onLine) {
      // Offline (oder Server nicht erreichbar): Operation in die Warteschlange
      try {
        await queueOperation(
          wasEditing
            ? { op: 'update', pointId: wasEditing, data: payload }
            : { op: 'create', data: payload }
        );
        closeForm();
        await refreshPending();
        renderAll();
        showToast(
          wasEditing
            ? 'Offline – die Änderung wird übertragen, sobald wieder Verbindung besteht.'
            : 'Offline gespeichert – wird übertragen, sobald wieder Verbindung besteht.'
              + (photoFile ? ' Das Foto muss danach separat ergänzt werden.' : ''),
          'info',
          6000
        );
      } catch {
        errorEl.textContent = 'Offline-Speicherung fehlgeschlagen. Bitte erneut versuchen.';
      }
    } else {
      // Server hat abgelehnt (z. B. ungültige Eingabe) – Formular bleibt mit Werten offen
      errorEl.textContent = err.message;
    }
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Speichern';
  }
});

// ============================================================
// Offline-Warteschlange (IndexedDB)
// ============================================================
function openQueueDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('kataster-queue', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('pending')) {
        req.result.createObjectStore('pending', { keyPath: 'localId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function queueOperation({ op, pointId = null, data }) {
  const db = await openQueueDb();
  const item = {
    localId: Date.now() + '-' + Math.random().toString(36).slice(2),
    op,
    pointId,
    data,
    queuedAt: Date.now(),
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending', 'readwrite');
    tx.objectStore('pending').put(item);
    tx.oncomplete = () => resolve(item.localId);
    tx.onerror = () => reject(tx.error);
  });
}

async function getPendingPoints() {
  const db = await openQueueDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending', 'readonly');
    const req = tx.objectStore('pending').getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function removePendingPoint(localId) {
  const db = await openQueueDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending', 'readwrite');
    tx.objectStore('pending').delete(localId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function markPendingError(localId, errorMessage) {
  const db = await openQueueDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending', 'readwrite');
    const store = tx.objectStore('pending');
    const req = store.get(localId);
    req.onsuccess = () => {
      const item = req.result;
      if (!item) return;
      item.error = errorMessage;
      store.put(item);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function refreshPending() {
  try {
    const items = await getPendingPoints();
    pendingPoints = items.map(normalizePending);
  } catch {
    pendingPoints = [];
  }
  updateConnectivityUI();
}

function updateConnectivityUI() {
  const badge = $('offline-badge');
  if (!badge) return;
  const creates = pendingPoints.filter((p) => p.op !== 'update').length;
  const updates = pendingPoints.filter((p) => p.op === 'update').length;
  const offline = !navigator.onLine || apiOffline;
  let text = offline ? 'Offline – gespeicherte Daten' : '';
  if (pendingPoints.length) {
    const parts = [];
    if (creates) parts.push(creates + (creates === 1 ? ' neuer Punkt' : ' neue Punkte'));
    if (updates) parts.push(updates + (updates === 1 ? ' Änderung' : ' Änderungen'));
    text = (text ? text + ' · ' : '') + parts.join(', ') + ' warten';
  }
  badge.textContent = text || 'Offline – gespeicherte Daten';
  badge.classList.toggle('show', Boolean(text));
}

async function syncPendingPoints() {
  if (syncingPending || !navigator.onLine) return;
  syncingPending = true;
  try {
    const pending = (await getPendingPoints()).map(normalizePending);
    for (const item of pending) {
      try {
        if (item.op === 'update') {
          await api('/api/points/' + item.pointId, { method: 'PUT', body: JSON.stringify(item.data) });
        } else {
          await api('/api/points', { method: 'POST', body: JSON.stringify(item.data) });
        }
        await removePendingPoint(item.localId);
      } catch (err) {
        if (err.status === 0) break; // wirklich offline, später erneut versuchen
        // Server hat abgelehnt (z. B. ungültige Daten): markieren, nicht endlos wiederholen
        await markPendingError(item.localId, err.message).catch(() => {});
        showToast(
          'Ein zwischengespeicherter Eintrag ("' + (item.data?.name || 'unbenannt') + '") konnte nicht übertragen werden: ' + err.message,
          'error',
          7000
        );
        break;
      }
    }
    await refreshPending();
    if (pending.length) await loadPoints();
  } finally {
    syncingPending = false;
  }
}

window.addEventListener('online', () => {
  apiOffline = false;
  updateConnectivityUI();
  syncPendingPoints();
});
window.addEventListener('offline', updateConnectivityUI);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && navigator.onLine) syncPendingPoints();
});

// ============================================================
// Einstellungen
// ============================================================
let settingsCache = null;

async function loadSettingsView() {
  const username = localStorage.getItem('username') || '–';
  const role = localStorage.getItem('role') === 'admin' ? 'Admin' : 'Gruppenführer';
  $('settings-whoami').textContent = `${username} (${role})`;

  const isAdmin = localStorage.getItem('role') === 'admin';
  $('wehrname-edit-btn').style.display = isAdmin ? 'inline-block' : 'none';
  $('wehrname-form').style.display = 'none';
  $('password-error').textContent = '';

  try {
    settingsCache = await api('/api/settings');
    localStorage.setItem('settings_cache', JSON.stringify(settingsCache));
  } catch {
    settingsCache = readJson('settings_cache');
  }
  if (settingsCache) {
    $('wehrname-display').textContent = settingsCache.wehrname || '–';
    $('s-wehrname').value = settingsCache.wehrname || '';
    $('s-overdue-months').value = settingsCache.overdue_months || 12;
  } else {
    $('wehrname-display').textContent = '–';
  }
}

$('wehrname-edit-btn').addEventListener('click', () => {
  $('wehrname-error').textContent = '';
  $('wehrname-form').style.display = 'flex';
  $('s-wehrname').focus();
});
$('wehrname-cancel').addEventListener('click', () => {
  $('wehrname-form').style.display = 'none';
});
$('wehrname-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('wehrname-error');
  const saveBtn = $('wehrname-save');
  if (saveBtn.disabled) return;
  errorEl.textContent = '';
  const wehrname = $('s-wehrname').value.trim();
  const overdue_months = Number($('s-overdue-months').value);
  if (!wehrname) { errorEl.textContent = 'Bitte einen Namen eingeben.'; return; }
  if (!Number.isInteger(overdue_months) || overdue_months < 1 || overdue_months > 120) {
    errorEl.textContent = 'Prüfintervall muss zwischen 1 und 120 Monaten liegen.';
    return;
  }
  saveBtn.disabled = true;
  saveBtn.textContent = 'Speichere …';
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ wehrname, overdue_months }) });
    $('wehrname-display').textContent = wehrname;
    $('wehrname-form').style.display = 'none';
    $('wehr-title').textContent = wehrname;
    OVERDUE_MONTHS = overdue_months;
    localStorage.setItem('wehrname_cache', wehrname);
    if (settingsCache) {
      settingsCache.wehrname = wehrname;
      settingsCache.overdue_months = overdue_months;
      localStorage.setItem('settings_cache', JSON.stringify(settingsCache));
    }
    renderAll();
    showToast('Einstellungen gespeichert.', 'success');
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Speichern';
  }
});

$('password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('password-error');
  const saveBtn = $('password-save');
  if (saveBtn.disabled) return;
  errorEl.textContent = '';
  const currentPassword = $('s-current-password').value;
  const pw1 = $('s-new-password').value;
  const pw2 = $('s-new-password-repeat').value;
  if (!currentPassword) {
    errorEl.textContent = 'Bitte das aktuelle Passwort eingeben.';
    return;
  }
  if (pw1 !== pw2) {
    errorEl.textContent = 'Die neuen Passwörter stimmen nicht überein.';
    return;
  }
  if (pw1.length < 8) {
    errorEl.textContent = 'Das neue Passwort muss mindestens 8 Zeichen haben.';
    return;
  }
  if (pw1 === currentPassword) {
    errorEl.textContent = 'Das neue Passwort muss sich vom aktuellen unterscheiden.';
    return;
  }
  saveBtn.disabled = true;
  saveBtn.textContent = 'Speichere …';
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword: pw1 }),
    });
    $('password-form').reset();
    showToast('Passwort wurde geändert.', 'success');
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Passwort ändern';
  }
});

$('logout-btn').addEventListener('click', () => {
  if (!confirm('Wirklich abmelden?')) return;
  clearSession();
  clearApiCache();
  location.reload();
});

// ============================================================
// Esc-Taste schließt die oberste offene Ebene (komfortabel am Desktop)
// ============================================================
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if ($('photo-lightbox').classList.contains('open')) {
    $('photo-lightbox').classList.remove('open');
  } else if ($('history-overlay').classList.contains('open')) {
    $('history-overlay').classList.remove('open');
  } else if ($('form-overlay').classList.contains('open')) {
    closeForm();
  } else if ($('sheet').classList.contains('open')) {
    $('sheet').classList.remove('open');
  } else if (placementMode) {
    cancelPlacement();
  }
});

// ============================================================
// Start
// ============================================================
if (getToken()) {
  showMain();
} else {
  showLogin();
}

if (navigator.onLine) syncPendingPoints();

// Service Worker registrieren (nur über HTTPS bzw. localhost verfügbar)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/service-worker.js').catch((err) =>
      console.warn('Service Worker konnte nicht registriert werden:', err)
    );
  });
}

// ============================================================
// Formular-Höhe an die tatsächlich sichtbare Fläche koppeln
// (wichtig auf iOS: die Tastatur verkleinert den sichtbaren Bereich,
// ohne dass sich vh-Einheiten mitändern - sonst rutscht das unter der
// Tastatur "abgeschnittene" Formular außer Reichweite)
// ============================================================
if (window.visualViewport) {
  const desktopMQ = window.matchMedia('(min-width: 900px)');
  const adjustFormViewport = () => {
    // Wichtig: die Fenster liegen INNERHALB von #view-map (unter Topbar,
    // Filter-Chips und Navigation) - die tatsächlich verfügbare Fläche ist
    // also kleiner als das Fenster. Gleichzeitig muss auf iOS die verkleinerte
    // Fläche bei eingeblendeter Tastatur (visualViewport) respektiert werden.
    // Von beiden Werten gilt immer der kleinere, sonst wird die Kopfzeile
    // des Formulars/Sheets oben hinter der Topbar abgeschnitten.
    const viewMap = $('view-map');
    const containerPx = viewMap ? viewMap.clientHeight : window.innerHeight;
    const availablePx = Math.round(Math.min(window.visualViewport.height * 0.92, containerPx - 8));
    ['point-form', 'sheet', 'history-panel'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      // Auf dem Desktop liegt das Detail-Sheet als Seitenpanel mit festem
      // Rand (top/bottom 16px) - dort passt die 92%-Rechnung nicht mehr.
      el.style.maxHeight = (id === 'sheet' && desktopMQ.matches)
        ? Math.max(200, Math.min(containerPx - 32, availablePx)) + 'px'
        : availablePx + 'px';
    });
  };
  window.visualViewport.addEventListener('resize', adjustFormViewport);
  window.visualViewport.addEventListener('scroll', adjustFormViewport);
  adjustFormViewport();
}
