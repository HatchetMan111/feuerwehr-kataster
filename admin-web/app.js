// ============================================================
// Feuerwehr-Kataster – Verwaltungsoberfläche
// ============================================================

const COLORS = { teal: '#0F6E56', coral: '#993C1D', gray: '#5F5E5A', blue: '#2F7BC4' };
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

let map, markersLayer, categories = [], allPoints = [];
let selectedPoint = null;
let editingPointId = null;
let pendingClickLatLng = null;
let tempMarker = null;
let placementMode = false;
let homeView = null;
let initialFitDone = false;
let OVERDUE_MONTHS = 12;
let listLoading = true;
let listError = null;
let photoPromise = null;

const $ = (id) => document.getElementById(id);

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function getToken() { return localStorage.getItem('token'); }
function setSession(token, role, username) {
  localStorage.setItem('token', token);
  localStorage.setItem('role', role);
  localStorage.setItem('username', username);
}
function clearSession() {
  ['token', 'role', 'username'].forEach((k) => localStorage.removeItem(k));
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
    showLogin();
    showToast('Sitzung abgelaufen – bitte neu anmelden.', 'error');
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
  if (!checked) return true;
  const limit = new Date();
  limit.setMonth(limit.getMonth() - OVERDUE_MONTHS);
  return checked < limit;
}

// ============================================================
// Login
// ============================================================
function showLogin() {
  closeForm();
  $('detail-panel').classList.remove('open');
  $('login-screen').style.display = 'flex';
  $('app-shell').classList.remove('visible');
}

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
    setSession(data.token, data.role, data.username);
    $('login-password').value = '';
    startApp();
  } catch (err) {
    errorEl.textContent = err.status === 0
      ? 'Keine Verbindung zum Server. Bitte Netz prüfen und erneut versuchen.'
      : err.message;
  } finally {
    submit.disabled = false;
    submit.textContent = 'Anmelden';
  }
});

function startApp() {
  $('login-screen').style.display = 'none';
  $('app-shell').classList.add('visible');
  const isAdmin = localStorage.getItem('role') === 'admin';
  $('user-admin').style.display = isAdmin ? 'block' : 'none';
  $('wehrname-row').style.display = isAdmin ? 'flex' : 'none';
  $('whoami-name').textContent = localStorage.getItem('username') || '–';

  initMap();
  loadSystemStatus();
  (async () => {
    await Promise.allSettled([loadSettings(), loadCategories()]);
    await loadPoints();
  })();
}

$('disk-warning-dismiss').addEventListener('click', () => {
  $('disk-warning').classList.remove('show');
  sessionStorage.setItem('disk-warning-dismissed', 'true');
});

if (getToken()) startApp();

// ============================================================
// Karte
// ============================================================
function parseHomeFromSettings(s) {
  if (!s || s.home_lat == null || s.home_lng == null || s.home_lat === '' || s.home_lng === '') return null;
  const lat = Number(s.home_lat);
  const lng = Number(s.home_lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const radius = Number(s.home_radius);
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
  if (allPoints.length) {
    initialFitDone = true;
    const bounds = L.latLngBounds(allPoints.map((p) => [p.lat, p.lng]));
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
  } else if (homeView) {
    initialFitDone = true;
    map.setView([homeView.lat, homeView.lng], homeZoomFor(homeView));
  }
}

function initMap() {
  if (map) return;
  map = L.map('map').setView([51.1657, 10.4515], 6); // Deutschland-Übersicht als Fallback
  if (homeView) map.setView([homeView.lat, homeView.lng], homeZoomFor(homeView));
  L.tileLayer('/tiles/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap-Mitwirkende' }).addTo(map);
  markersLayer = L.layerGroup().addTo(map);

  map.on('click', (e) => {
    if (placementMode) {
      placementMode = false;
      $('placement-banner').classList.remove('show');
      pendingClickLatLng = e.latlng;
      placeTempMarker(e.latlng);
      openForm(null);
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
  tempMarker = L.marker(latlng, { icon: pinIcon('blue', false, true), draggable: true }).addTo(map);
  tempMarker.on('dragend', () => {
    const pos = tempMarker.getLatLng();
    pendingClickLatLng = pos;
    $('form-coords').textContent = pos.lat.toFixed(5) + ', ' + pos.lng.toFixed(5);
  });
}

function clearTempMarker() {
  if (tempMarker && map) { map.removeLayer(tempMarker); tempMarker = null; }
}

function pinIcon(colorKey, overdue, draggableLook) {
  const color = COLORS[colorKey] || COLORS.gray;
  const size = draggableLook ? 26 : 20;
  const warningDot = overdue
    ? `<div style="position:absolute; top:-2px; right:-2px; width:9px; height:9px; border-radius:50%; background:#993C1D; border:1.5px solid white;"></div>`
    : '';
  const html = `
    <div style="position:relative; width:${size}px; height:${size}px;">
      <div style="width:${size}px;height:${size}px;border-radius:50%;background:${color};border:2px solid rgba(0,0,0,0.3);"></div>
      ${warningDot}
    </div>`;
  return L.divIcon({ html, className: '', iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
}

// ============================================================
// Daten laden
// ============================================================
function populateCategorySelect() {
  const select = $('f-category');
  if (!categories.length) {
    select.innerHTML = '<option value="">Keine Kategorien verfügbar</option>';
    return;
  }
  select.innerHTML = categories.map((c) => `<option value="${Number(c.id)}">${escapeHtml(c.label)}</option>`).join('');
}

async function loadCategories() {
  try {
    categories = await api('/api/categories');
  } catch (err) {
    categories = [];
    if (err.status !== 401) showToast('Kategorien konnten nicht geladen werden: ' + err.message, 'error');
  }
  populateCategorySelect();
}

async function loadSettings() {
  try {
    const s = await api('/api/settings');
    $('wehr-title').textContent = s.wehrname || 'Feuerwehr-Kataster';
    $('s-wehrname').value = s.wehrname || '';
    $('s-overdue-months').value = s.overdue_months || 12;
    if (Number(s.overdue_months) > 0) OVERDUE_MONTHS = Number(s.overdue_months);
    const home = parseHomeFromSettings(s);
    if (home) {
      homeView = home;
      if (!initialFitDone && map && !allPoints.length) {
        map.setView([home.lat, home.lng], homeZoomFor(home));
      }
    }
    renderList();
    renderMarkers();
  } catch { /* Anzeige funktioniert auch mit Standardwerten */ }
}

async function loadSystemStatus() {
  try {
    const s = await api('/api/system-status');
    if (s.warning && sessionStorage.getItem('disk-warning-dismissed') !== 'true') {
      $('disk-warning-percent').textContent = s.disk_percent ? ` (${s.disk_percent}% belegt)` : '';
      $('disk-warning').classList.add('show');
    }
  } catch { /* Status ist optional */ }
}

function setMapLoading(show) {
  $('map-loading').hidden = !show;
}

async function loadPoints() {
  listLoading = true;
  listError = null;
  setMapLoading(true);
  renderList();
  try {
    allPoints = await api('/api/points');
    listError = null;
  } catch (err) {
    if (err.status !== 401) {
      listError = err.message;
      showToast('Punkte konnten nicht geladen werden: ' + err.message, 'error');
    }
  } finally {
    listLoading = false;
    setMapLoading(false);
  }
  renderList();
  renderMarkers();
  applyInitialView();
}

// Liste optional nach Suchbegriff (Name/Kategorie) filtern
function filteredPoints() {
  const q = ($('point-search')?.value || '').trim().toLowerCase();
  if (!q) return allPoints;
  return allPoints.filter((p) =>
    ((p.name || '') + ' ' + (p.category_label || '')).toLowerCase().includes(q)
  );
}

$('point-search').addEventListener('input', () => renderList());

function renderList() {
  const list = $('point-list');
  if (!list) return;

  if (listLoading && !allPoints.length) {
    list.innerHTML = '<div class="list-state"><span class="spinner" aria-hidden="true"></span><p>Lade Punkte …</p></div>';
    return;
  }
  if (listError && !allPoints.length) {
    list.innerHTML = `<div class="list-state">
      <h3>Punkte konnten nicht geladen werden</h3>
      <p>${escapeHtml(listError)}</p>
      <button type="button" id="list-retry">Erneut versuchen</button>
    </div>`;
    $('list-retry').addEventListener('click', loadPoints);
    return;
  }

  const points = filteredPoints();
  if (!points.length) {
    const hasAny = allPoints.length > 0;
    list.innerHTML = hasAny
      ? `<div class="list-state">
           <h3>Keine Punkte gefunden</h3>
           <p>Kein Eintrag passt zu „${escapeHtml($('point-search').value.trim())}“.</p>
           <button type="button" class="secondary" id="search-reset">Suche zurücksetzen</button>
         </div>`
      : `<div class="list-state">
           <h3>Noch keine Punkte erfasst</h3>
           <p>Lege den ersten Punkt an: auf „Neuen Punkt anlegen“ klicken und die Position auf der Karte wählen.</p>
           <button type="button" id="list-add-first">Ersten Punkt anlegen</button>
         </div>`;
    const reset = $('search-reset');
    if (reset) reset.addEventListener('click', () => { $('point-search').value = ''; renderList(); });
    const addFirst = $('list-add-first');
    if (addFirst) addFirst.addEventListener('click', startPlacement);
    return;
  }

  list.innerHTML = points
    .map((p) => `
      <div class="point-row" data-id="${Number(p.id)}" role="button" tabindex="0">
        <span class="dot ${escapeHtml(p.category_color || 'gray')}"></span>
        <div class="info">
          <div class="name">${escapeHtml(p.name)}</div>
          <div class="meta">${escapeHtml(p.category_label || '')}${p.capacity_liters != null ? ' · ' + Number(p.capacity_liters).toLocaleString('de-DE') + ' L' : ''}</div>
        </div>
        ${isOverdue(p) ? '<span class="overdue-badge" title="Prüfung überfällig">⚠️</span>' : ''}
      </div>`)
    .join('');

  list.querySelectorAll('.point-row').forEach((row) => {
    const point = allPoints.find((p) => p.id === Number(row.dataset.id));
    if (!point) return;
    row.addEventListener('click', () => focusPoint(point));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        focusPoint(point);
      }
    });
  });
}

// Punkt ins Zentrum rücken und Detailpanel öffnen - das Ziel-Zentrum wird
// direkt so berechnet, dass der Marker NEBEN dem Panel liegt (nicht unter
// ihm). Gemessen wird am Karten-Container (nicht am Fenster!), weil die
// Karte neben der Sidebar liegt. Ein einziger setView-Aufruf, weil ein
// nachgelagertes panTo mit einer laufenden Zoom-Animation kollidiert.
function focusPoint(point) {
  showDetail(point); // Panel zuerst öffnen, damit Breite/Höhe gemessen werden können
  const panel = $('detail-panel');
  const zoom = 16;
  let target = L.latLng(point.lat, point.lng);
  const mapRect = $('map').getBoundingClientRect();
  const desktop = window.matchMedia('(min-width: 861px)').matches;
  if (desktop) {
    // Panel liegt rechts -> Marker links davon halten
    const wantX = mapRect.width - panel.offsetWidth - 16 - 24; // linke Panelkante minus Luft
    const delta = wantX - mapRect.width / 2;
    target = map.unproject(map.project(target, zoom).subtract([delta, 0]), zoom);
  } else {
    // Panel liegt unten (Mobil-Layout) -> Marker oberhalb halten
    const height = Math.min(panel.offsetHeight, window.innerHeight * 0.72);
    const wantY = mapRect.height - height - 24;
    const delta = wantY - mapRect.height / 2;
    target = map.unproject(map.project(target, zoom).subtract([0, delta]), zoom);
  }
  map.setView(target, zoom);
}

function renderMarkers() {
  if (!markersLayer) return;
  markersLayer.clearLayers();
  allPoints
    .filter((p) => p.id !== editingPointId)
    .forEach((p) => {
      const marker = L.marker([p.lat, p.lng], {
        icon: pinIcon(p.category_color, isOverdue(p)),
        // Während der Platzierung nicht interaktiv, damit der Kartenklick
        // auch über einem bestehenden Marker ankommt.
        interactive: !placementMode,
      });
      marker.on('click', () => focusPoint(p));
      marker.addTo(markersLayer);
    });
}

// ============================================================
// Detailpanel
// ============================================================
function closeDetail() {
  $('detail-panel').classList.remove('open');
}

function showDetail(p) {
  // Falls gerade ein anderer Punkt bearbeitet wird: Formular schließen,
  // sonst könnte man versehentlich am falschen Punkt speichern.
  if ($('form-overlay').classList.contains('open')) {
    closeForm();
  }
  selectedPoint = p;
  $('detail-title').textContent = p.name;
  $('detail-category').textContent = p.category_label || '–';
  $('detail-capacity').textContent = p.capacity_liters != null ? Number(p.capacity_liters).toLocaleString('de-DE') + ' Liter' : '–';
  $('detail-access').textContent = p.accessibility || '–';
  $('detail-condition').textContent = p.condition_note || '–';
  $('detail-owner').textContent = p.owner_name || '–';
  $('detail-phone').textContent = p.owner_phone || '–';
  $('detail-key').textContent = p.key_deposit_note || '–';
  $('detail-checked').textContent = p.last_checked ? new Date(p.last_checked).toLocaleDateString('de-DE') : '–';

  const photoEl = $('detail-photo');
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
  $('detail-overdue-warning').style.display = isOverdue(p) ? 'block' : 'none';
  $('detail-delete').style.display = localStorage.getItem('role') === 'admin' ? 'block' : 'none';
  $('detail-panel').classList.add('open');
}

$('detail-close').addEventListener('click', closeDetail);

$('detail-edit').addEventListener('click', () => {
  if (!selectedPoint) return;
  const point = selectedPoint;
  closeDetail();
  openForm(point);
});

// Foto anklickbar: Vollbild-Ansicht wie in der Einsatz-App
$('detail-photo').addEventListener('click', () => {
  const src = $('detail-photo').src;
  if (!src) return;
  $('admin-lightbox-img').src = src;
  $('admin-lightbox').classList.add('open');
});
$('admin-lightbox-close').addEventListener('click', () => {
  $('admin-lightbox').classList.remove('open');
});
$('admin-lightbox').addEventListener('click', (e) => {
  if (e.target.id === 'admin-lightbox') $('admin-lightbox').classList.remove('open');
});

// Esc schließt die oberste offene Ebene
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if ($('admin-lightbox').classList.contains('open')) {
    $('admin-lightbox').classList.remove('open');
  } else if ($('history-overlay').classList.contains('open')) {
    $('history-overlay').classList.remove('open');
  } else if ($('deleted-points-overlay').classList.contains('open')) {
    $('deleted-points-overlay').classList.remove('open');
  } else if ($('form-overlay').classList.contains('open')) {
    closeForm();
  } else if (placementMode) {
    cancelPlacement();
  } else if ($('detail-panel').classList.contains('open')) {
    closeDetail();
  }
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
  if (!selectedPoint) return;
  const listEl = $('history-list');
  listEl.innerHTML = '<div class="list-state"><span class="spinner" aria-hidden="true"></span><p>Lade Verlauf …</p></div>';
  try {
    const entries = await api(`/api/points/${selectedPoint.id}/history`);
    if (!entries.length) {
      listEl.innerHTML = '<div class="list-state"><p>Noch keine Einträge vorhanden.</p></div>';
      return;
    }
    listEl.innerHTML = entries
      .map((e) => {
        const when = new Date(e.changed_at).toLocaleString('de-DE');
        const who = e.username ? escapeHtml(e.username) : 'Unbekannt';
        const label = escapeHtml(HISTORY_LABELS[e.change_type] || e.change_type);
        const summary = summarizeHistory(e);
        return `<div class="history-entry">
            <div class="type">${label}</div>
            <div class="meta">${when} · ${who}</div>
            ${summary ? `<div class="detail">${summary}</div>` : ''}
          </div>`;
      })
      .join('');
  } catch (err) {
    listEl.innerHTML = `<div class="list-state">
        <p>Verlauf konnte nicht geladen werden${err.status === 0 ? ' (keine Verbindung)' : ''}.</p>
        <button type="button" id="history-retry">Erneut versuchen</button>
      </div>`;
    $('history-retry').addEventListener('click', loadHistory);
  }
}

$('detail-history').addEventListener('click', () => {
  if (!selectedPoint) return;
  $('history-overlay').classList.add('open');
  loadHistory();
});

$('history-close').addEventListener('click', () => {
  $('history-overlay').classList.remove('open');
});

// ============================================================
// Gelöschte Punkte (nur Admin)
// ============================================================
const deletedPointsBtn = $('deleted-points-btn');
if (deletedPointsBtn) {
  deletedPointsBtn.addEventListener('click', openDeletedPoints);
}

async function openDeletedPoints() {
  const listEl = $('deleted-points-list');
  listEl.innerHTML = '<div class="list-state"><span class="spinner" aria-hidden="true"></span><p>Lade gelöschte Punkte …</p></div>';
  $('deleted-points-overlay').classList.add('open');
  try {
    const entries = await api('/api/points/deleted');
    if (!entries.length) {
      listEl.innerHTML = '<div class="list-state"><p>Keine gelöschten Punkte vorhanden.</p></div>';
      return;
    }
    listEl.innerHTML = entries
      .map((e) => {
        const d = e.old_data || {};
        const when = new Date(e.changed_at).toLocaleString('de-DE');
        const who = e.username ? escapeHtml(e.username) : 'Unbekannt';
        const category = categories.find((c) => c.id === d.category_id);
        return `
          <div class="deleted-point-entry" data-point-id="${Number(e.point_id)}">
            <div class="name">${escapeHtml(d.name || 'Unbenannt')}</div>
            <div class="meta">${category ? escapeHtml(category.label) + ' · ' : ''}gelöscht am ${when} von ${who}</div>
            <button type="button" class="restore-btn">Wiederherstellen</button>
          </div>`;
      })
      .join('');

    listEl.querySelectorAll('.restore-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const entry = btn.closest('.deleted-point-entry');
        const pointId = entry.dataset.pointId;
        if (!confirm('Diesen Punkt wieder als neuen Punkt anlegen? Ein altes Foto muss ggf. neu hochgeladen werden.')) return;
        btn.disabled = true;
        btn.textContent = 'Stelle wieder her …';
        try {
          await api(`/api/points/deleted/${pointId}/restore`, { method: 'POST' });
          $('deleted-points-overlay').classList.remove('open');
          await loadPoints();
          showToast('Punkt wurde wiederhergestellt.', 'success');
        } catch (err) {
          showToast('Wiederherstellen fehlgeschlagen: ' + err.message, 'error');
          btn.disabled = false;
          btn.textContent = 'Wiederherstellen';
        }
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="list-state">
        <p>Gelöschte Punkte konnten nicht geladen werden${err.status === 0 ? ' (keine Verbindung)' : ''}.</p>
        <button type="button" id="deleted-retry">Erneut versuchen</button>
      </div>`;
    $('deleted-retry').addEventListener('click', openDeletedPoints);
  }
}

$('deleted-points-close').addEventListener('click', () => {
  $('deleted-points-overlay').classList.remove('open');
});

$('detail-delete').addEventListener('click', async () => {
  if (!selectedPoint) return;
  const point = selectedPoint;
  if (!confirm(`"${point.name}" wirklich endgültig löschen? Der Verlauf bleibt archiviert, das Foto wird entfernt.`)) return;
  const btn = $('detail-delete');
  btn.disabled = true;
  try {
    await api('/api/points/' + point.id, { method: 'DELETE' });
    closeDetail();
    await loadPoints();
    showToast('Punkt wurde gelöscht.', 'success');
  } catch (err) {
    showToast('Löschen fehlgeschlagen: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

// ============================================================
// Formular
// ============================================================
function startPlacement() {
  closeDetail();
  if ($('form-overlay').classList.contains('open')) closeForm();
  cancelPlacement();
  placementMode = true;
  editingPointId = null;
  pendingClickLatLng = null;
  clearTempMarker();
  renderMarkers();
  $('placement-banner').classList.add('show');
}

function cancelPlacement() {
  placementMode = false;
  const banner = $('placement-banner');
  if (banner) banner.classList.remove('show');
  if (markersLayer) renderMarkers();
}

$('new-point-btn').addEventListener('click', startPlacement);
$('placement-cancel').addEventListener('click', () => {
  cancelPlacement();
  clearTempMarker();
  pendingClickLatLng = null;
});

function openForm(point) {
  editingPointId = point ? point.id : null;
  if (point) {
    pendingClickLatLng = { lat: point.lat, lng: point.lng };
  }

  $('form-title').textContent = point ? 'Punkt bearbeiten' : 'Neuen Punkt anlegen';
  $('form-coords').textContent = pendingClickLatLng
    ? pendingClickLatLng.lat.toFixed(5) + ', ' + pendingClickLatLng.lng.toFixed(5)
    : '– auf die Karte klicken –';
  $('form-error').textContent = '';
  $('form-save').disabled = false;
  $('form-save').textContent = 'Speichern';

  if (point) {
    renderMarkers(); // blendet den bearbeiteten Punkt automatisch aus (editingPointId ist bereits gesetzt)
    placeTempMarker([point.lat, point.lng]);
  } else if (pendingClickLatLng) {
    placeTempMarker([pendingClickLatLng.lat, pendingClickLatLng.lng]);
  } else {
    clearTempMarker();
  }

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
      showToast('Foto konnte nicht gelesen werden – bitte ein anderes wählen.', 'error');
      photoPromise = null;
      $('f-photo').value = '';
    });
});

$('form-cancel').addEventListener('click', closeForm);

async function uploadPhotoIfAny(pointId, photoFile) {
  if (!photoFile) return;
  try {
    const base64 = photoPromise ? await photoPromise : null;
    if (!base64) return;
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
    errorEl.textContent = 'Bitte zuerst eine Position auf der Karte wählen (Formular schließen und erneut „Neuen Punkt anlegen“).';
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
    errorEl.textContent = 'Bitte eine Kategorie wählen.';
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
  const wasEditing = Boolean(editingPointId);

  saveBtn.disabled = true;
  saveBtn.textContent = 'Speichere …';
  try {
    let savedId = editingPointId;
    if (editingPointId) {
      await api('/api/points/' + editingPointId, { method: 'PUT', body: JSON.stringify(payload) });
    } else {
      const created = await api('/api/points', { method: 'POST', body: JSON.stringify(payload) });
      savedId = created.id;
    }
    await uploadPhotoIfAny(savedId, photoFile);
    closeForm();
    await loadPoints();
    showToast(wasEditing ? 'Änderungen gespeichert.' : 'Punkt gespeichert.', 'success');
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Speichern';
  }
});

// ============================================================
// Nutzerverwaltung (nur Admin)
// ============================================================
const userForm = $('user-form');
if (userForm) {
  userForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errorEl = $('user-error');
    const submit = $('user-submit');
    if (submit.disabled) return;
    errorEl.textContent = '';
    const username = $('u-username').value.trim();
    const password = $('u-password').value;
    const role = $('u-role').value;
    if (username.length < 3) {
      errorEl.textContent = 'Benutzername muss mindestens 3 Zeichen lang sein.';
      return;
    }
    if (!/^[A-Za-z0-9._-]+$/.test(username)) {
      errorEl.textContent = 'Benutzername darf nur Buchstaben, Ziffern, Punkt, Bindestrich und Unterstrich enthalten.';
      return;
    }
    if (password.length < 8) {
      errorEl.textContent = 'Passwort muss mindestens 8 Zeichen haben.';
      return;
    }
    submit.disabled = true;
    submit.textContent = 'Lege an …';
    try {
      await api('/api/users', { method: 'POST', body: JSON.stringify({ username, password, role }) });
      showToast('Nutzer "' + username + '" wurde angelegt.', 'success');
      userForm.reset();
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      submit.disabled = false;
      submit.textContent = 'Nutzer anlegen';
    }
  });
}

// ============================================================
// Mein Konto: Wehrname, Passwort, Abmelden
// ============================================================
const wehrnameSaveBtn = $('wehrname-save-btn');
if (wehrnameSaveBtn) {
  wehrnameSaveBtn.addEventListener('click', async () => {
    const errorEl = $('settings-error');
    const wehrname = $('s-wehrname').value.trim();
    const overdue_months = Number($('s-overdue-months').value);
    errorEl.textContent = '';
    if (!wehrname) {
      errorEl.textContent = 'Name der Feuerwehr darf nicht leer sein.';
      return;
    }
    if (!Number.isInteger(overdue_months) || overdue_months < 1 || overdue_months > 120) {
      errorEl.textContent = 'Prüfintervall muss zwischen 1 und 120 Monaten liegen.';
      return;
    }
    wehrnameSaveBtn.disabled = true;
    wehrnameSaveBtn.textContent = 'Speichere …';
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ wehrname, overdue_months }) });
      $('wehr-title').textContent = wehrname;
      OVERDUE_MONTHS = overdue_months;
      renderList();
      renderMarkers();
      showToast('Einstellungen gespeichert.', 'success');
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      wehrnameSaveBtn.disabled = false;
      wehrnameSaveBtn.textContent = 'Einstellungen speichern';
    }
  });
}

$('password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('password-error');
  const submit = $('password-submit');
  if (submit.disabled) return;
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
  submit.disabled = true;
  submit.textContent = 'Speichere …';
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
    submit.disabled = false;
    submit.textContent = 'Passwort ändern';
  }
});

$('logout-btn').addEventListener('click', () => {
  if (!confirm('Wirklich abmelden?')) return;
  clearSession();
  $('login-screen').style.display = 'flex';
  $('app-shell').classList.remove('visible');
  $('login-username').value = localStorage.getItem('username') || '';
  $('login-password').value = '';
  $('login-error').textContent = '';
  $('login-password').focus();
});
