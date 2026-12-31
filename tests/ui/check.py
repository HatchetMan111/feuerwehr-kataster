#!/usr/bin/env python3
"""Playwright-Prüfung für Feuerwehr-Kataster (Mobile, Desktop, PWA, Offline).

Startet den Mock-Server (tests/ui/mock-server.mjs), prüft beide Oberflächen
über mehrere Breiten, PWA-Bausteine, Offline-Verhalten und erzeugt die
Screenshots werden nach tests/ui/preview-*.png geschrieben (nicht versioniert).
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PORT = 4173
BASE = f"http://127.0.0.1:{PORT}"
MOBILE_WIDTHS = [320, 360, 375, 390, 414, 430]
DESKTOP_WIDTHS = [1024, 1280, 1440, 1920, 768]
DEMO_USER = "admin"
DEMO_PASS = "DemoPasswort123"

failures = []
passes = 0


def check(cond, name, detail=""):
    global passes
    if cond:
        passes += 1
        print(f"  ✔ {name}")
    else:
        failures.append(f"{name}{(': ' + detail) if detail else ''}")
        print(f"  ✘ {name}{(' – ' + detail) if detail else ''}")


def wait_for_server(timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(BASE + "/api/health", timeout=2) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.2)
    return False


def login(page, user=DEMO_USER, password=DEMO_PASS, admin=False):
    page.locator("#login-username").fill(user)
    page.locator("#login-password").fill(password)
    page.locator("#login-form button[type=submit]").click()
    page.wait_for_selector("#app-shell.visible" if admin else "#main-screen", state="visible", timeout=10000)


def wait_pwa_ready(page):
    page.wait_for_function(
        "() => document.getElementById('map-loading') && document.getElementById('map-loading').hidden",
        timeout=10000,
    )
    page.wait_for_function(
        "() => document.querySelectorAll('.leaflet-marker-icon').length >= 1",
        timeout=10000,
    )


def check_no_horizontal_overflow(page, label):
    data = page.evaluate("""() => {
      const doc = document.documentElement;
      const before = window.scrollX;
      window.scrollTo(200, 0);
      const after = window.scrollX;
      window.scrollTo(0, 0);
      const overflow = [];
      const allowed = (el) => el.closest('.leaflet-container') || el.closest('.leaflet-control-container') ||
        el.closest('#filters') || el.closest('#toast-region');
      for (const el of document.querySelectorAll('body *')) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        if (el.classList.contains('sr-only')) continue;
        if (el.closest('[hidden]')) continue;
        // Nur sichtbare Elemente in offenen Containern prüfen
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (allowed(el)) continue;
        if (rect.right > window.innerWidth + 1 || rect.left < -1) {
          overflow.push((el.id || el.className || el.tagName) + ':' + Math.round(rect.left) + '..' + Math.round(rect.right));
        }
      }
      return {
        docScroll: doc.scrollWidth, bodyScroll: document.body.scrollWidth, inner: window.innerWidth,
        scrollXAfter: after, overflow: overflow.slice(0, 8),
      };
    }""")
    ok = (
        data["docScroll"] <= data["inner"] + 1
        and data["bodyScroll"] <= data["inner"] + 1
        and data["scrollXAfter"] == 0
        and not data["overflow"]
    )
    check(ok, f"{label}: kein horizontales Überlaufen", json.dumps(data) if not ok else "")


def check_input_font_sizes(page, label, scope=None, exclude_selectors=()):
    data = page.evaluate("""(scope) => {
      const root = scope ? document.querySelector(scope) : document;
      if (!root) return [];
      const bad = [];
      for (const el of root.querySelectorAll('input, select, textarea')) {
        if (el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio' || el.type === 'file') continue;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const size = parseFloat(style.fontSize);
        if (size < 16) bad.push((el.id || el.name || el.tagName) + '=' + size + 'px');
      }
      return bad;
    }""", scope)
    check(not data, f"{label}: Eingabefelder ≥ 16px", ", ".join(data))


def check_touch_targets(page, label):
    data = page.evaluate("""() => {
      const bad = [];
      const visible = (el) => {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
      };
      for (const el of document.querySelectorAll('button, a[href], select, input:not([type=hidden]):not([type=checkbox]):not([type=radio])')) {
        if (el.closest('.leaflet-control-container') || el.classList.contains('leaflet-control')) continue;
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 39.5) bad.push((el.id || el.textContent.trim().slice(0, 18) || el.tagName) + ':' + Math.round(r.height));
      }
      return bad.slice(0, 10);
    }""")
    check(not data, f"{label}: Touch-Ziele ≥ 40px", ", ".join(data))


def check_labels_visible(page, label):
    data = page.evaluate("""() => {
      const bad = [];
      for (const el of document.querySelectorAll('input:not([type=hidden]), select, textarea')) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (el.closest('[hidden]')) continue;
        const has = el.labels && el.labels.length > 0 && [...el.labels].some(l => {
          const s = getComputedStyle(l);
          const lr = l.getBoundingClientRect();
          return s.display !== 'none' && s.visibility !== 'hidden' && lr.width > 1 && lr.height > 1 && !l.classList.contains('sr-only');
        });
        if (!has) bad.push(el.id || el.name || el.tagName);
      }
      return bad;
    }""")
    check(not data, f"{label}: sichtbare Labels für alle Felder", ", ".join(data))


def collect_console(page, store):
    def on_console(msg):
        if msg.type == "error" and "Failed to load resource" not in msg.text:
            store.append("console: " + msg.text)
    def on_pageerror(err):
        store.append("pageerror: " + str(err))
    page.on("console", on_console)
    page.on("pageerror", on_pageerror)


def run_mobile_checks(browser):
    print("\n▶ Mobile (Einsatz-PWA)")
    for w in MOBILE_WIDTHS:
        ctx = browser.new_context(
            viewport={"width": w, "height": 844}, is_mobile=True, has_touch=True,
            device_scale_factor=3, locale="de-DE",
        )
        page = ctx.new_page()
        errors = []
        collect_console(page, errors)
        page.goto(BASE + "/", wait_until="networkidle")
        check_labels_visible(page, f"Login {w}px")
        check_input_font_sizes(page, f"Login {w}px")
        check_no_horizontal_overflow(page, f"Login {w}px")
        check_touch_targets(page, f"Login {w}px")
        # Login-Fehler bei falschem Passwort (kein Reload/kein Maskieren)
        page.locator("#login-username").fill(DEMO_USER)
        page.locator("#login-password").fill("falsch")
        page.locator("#login-form button[type=submit]").click()
        page.wait_for_selector("#login-error:not(:empty)", timeout=5000)
        check("falsch" in page.locator("#login-error").inner_text(), f"Login {w}px: falsche Anmeldung zeigt Fehlermeldung")
        login(page)
        wait_pwa_ready(page)
        check_no_horizontal_overflow(page, f"Karte {w}px")
        check_touch_targets(page, f"Karte {w}px")

        # Liste öffnen
        page.locator("#bottom-nav .nav-btn[data-view=list]").click()
        page.wait_for_selector("#view-list.active")
        check(page.locator(".mobile-point-row").count() == 5, f"Liste {w}px: 5 Demo-Punkte")
        check_labels_visible(page, f"Liste {w}px")
        check_input_font_sizes(page, f"Liste {w}px")
        check_no_horizontal_overflow(page, f"Liste {w}px")
        check_touch_targets(page, f"Liste {w}px")
        # Suche
        page.locator("#list-search").fill("Hydrant")
        check(page.locator(".mobile-point-row").count() == 1, f"Liste {w}px: Suche filtert")
        page.locator("#list-search").fill("gibtsnicht")
        check(page.locator(".empty-state").count() == 1, f"Liste {w}px: Leerzustand bei Suche")
        page.locator("#list-search").fill("")
        # Filter-Chips: coral ausblenden -> 4 Punkte, "Alle" -> wieder 5
        page.locator('#filters .chip[data-color="coral"]').click()
        check(page.locator(".mobile-point-row").count() == 4, f"Liste {w}px: Filter blendet Kategorie aus")
        check(page.locator('#filters .chip[data-color="coral"]').get_attribute("aria-pressed") == "false", f"Liste {w}px: Filter-Chip aria-pressed")
        page.locator('#filters .chip[data-color="all"]').click()
        check(page.locator(".mobile-point-row").count() == 5, f"Liste {w}px: Filter Alle zeigt alles")

        # Einstellungen
        page.locator("#bottom-nav .nav-btn[data-view=settings]").click()
        page.wait_for_selector("#view-settings.active")
        check(page.locator("#filters").is_hidden(), f"Einstellungen {w}px: Filterleiste ausgeblendet")
        check_labels_visible(page, f"Einstellungen {w}px")
        check_input_font_sizes(page, f"Einstellungen {w}px")
        check_no_horizontal_overflow(page, f"Einstellungen {w}px")
        check_touch_targets(page, f"Einstellungen {w}px")

        # Zurück zur Karte, Detail-Sheet via Liste
        page.locator("#bottom-nav .nav-btn[data-view=list]").click()
        page.locator(".mobile-point-row").first.click()
        page.wait_for_selector("#sheet.open")
        check("Löschteich Amtshof" in page.locator("#sheet-title").inner_text(), f"Sheet {w}px: Punktdetails")
        check(page.locator("#sheet-phone").inner_text() == "0000 0000000", f"Sheet {w}px: Telefon sichtbar")
        check(page.locator("#sheet-key").inner_text() == "Schlüsselrohr am Hoftor", f"Sheet {w}px: Schlüssel-Depot sichtbar")
        check_no_horizontal_overflow(page, f"Sheet {w}px")
        page.locator("#sheet-close").click()

        # Formular via FAB + Kartenklick
        page.locator("#fab-add").click()
        check(page.locator("#placement-banner").is_visible(), f"Karte {w}px: Platzierungshinweis sichtbar")
        box = page.locator("#map").bounding_box()
        page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.wait_for_selector("#form-overlay.open")
        check_labels_visible(page, f"Formular {w}px")
        check_input_font_sizes(page, f"Formular {w}px")
        check_no_horizontal_overflow(page, f"Formular {w}px")
        # Fehlerzustand: leerer Name
        page.locator("#form-save").click()
        check(page.locator("#form-error").inner_text().strip() != "", f"Formular {w}px: Inline-Fehlermeldung bei leerem Namen")
        page.locator("#form-cancel").click()
        check(not errors, f"{w}px: keine JS-/Konsolenfehler", "; ".join(errors[:3]))
        ctx.close()


def run_desktop_checks(browser):
    print("\n▶ Desktop (Einsatz-PWA)")
    for w in DESKTOP_WIDTHS:
        ctx = browser.new_context(viewport={"width": w, "height": 900}, locale="de-DE")
        page = ctx.new_page()
        errors = []
        collect_console(page, errors)
        page.goto(BASE + "/", wait_until="networkidle")
        login(page)
        wait_pwa_ready(page)
        check_no_horizontal_overflow(page, f"Desktop {w}px")
        check(page.locator("#bottom-nav").is_hidden(), f"Desktop {w}px: Bottom-Nav ausgeblendet") if w >= 900 else None
        if w >= 900:
            check(page.locator("#desktop-nav").is_visible(), f"Desktop {w}px: Desktop-Navigation sichtbar")
        # Fokus sichtbar per Tab
        page.keyboard.press("Tab")
        focus_ok = page.evaluate("""() => {
          const el = document.activeElement;
          if (!el || el === document.body) return false;
          const s = getComputedStyle(el);
          return el.matches(':focus-visible') && (parseFloat(s.outlineWidth) > 0 || s.boxShadow !== 'none');
        }""")
        check(focus_ok, f"Desktop {w}px: :focus-visible per Tab sichtbar")
        if w == 1440:
            page.screenshot(path=str(ROOT / "tests" / "ui" / "preview-desktop.png"))
        # Liste + Suche am Desktop
        nav_sel = "#desktop-nav" if w >= 900 else "#bottom-nav"
        page.locator(f"{nav_sel} .nav-btn[data-view=list]").click()
        page.wait_for_selector("#view-list.active")
        page.locator("#list-search").fill("Zisterne")
        check(page.locator(".mobile-point-row").count() == 1, f"Desktop {w}px: Suche in Liste")
        page.locator("#list-search").fill("")
        check(not errors, f"Desktop {w}px: keine JS-/Konsolenfehler", "; ".join(errors[:3]))
        ctx.close()


def run_mobile_screenshot(browser):
    ctx = browser.new_context(
        viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
        device_scale_factor=2, locale="de-DE",
    )
    page = ctx.new_page()
    page.goto(BASE + "/", wait_until="networkidle")
    login(page)
    wait_pwa_ready(page)
    time.sleep(0.5)
    page.screenshot(path=str(ROOT / "tests" / "ui" / "preview-mobile.png"))
    ctx.close()


def run_pwa_checks(browser):
    print("\n▶ PWA / Service Worker / Offline")
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, locale="de-DE")
    page = ctx.new_page()
    errors = []
    collect_console(page, errors)
    page.goto(BASE + "/", wait_until="networkidle")

    manifest_href = page.locator('link[rel="manifest"]').get_attribute("href")
    check(bool(manifest_href), "Manifest-Link vorhanden")
    manifest = page.evaluate("""async (href) => {
      const res = await fetch(href);
      return { status: res.status, type: res.headers.get('content-type'), body: await res.json() };
    }""", manifest_href)
    m = manifest["body"]
    check(manifest["status"] == 200, "Manifest lädt (200)")
    check("manifest+json" in (manifest["type"] or ""), "Manifest Content-Type", manifest["type"] or "")
    for field in ["name", "short_name", "start_url", "display", "theme_color", "background_color"]:
        check(bool(m.get(field)), f"Manifest-Feld: {field}")
    check(m.get("display") == "standalone", "Manifest display=standalone")
    sizes = {(i["sizes"], i.get("purpose", "any")) for i in m.get("icons", [])}
    check(("192x192", "any") in sizes, "Manifest Icon 192 (any)")
    check(("512x512", "any") in sizes, "Manifest Icon 512 (any)")
    check(any(i.get("purpose") == "maskable" and i["sizes"] in ("192x192", "512x512") for i in m.get("icons", [])), "Manifest maskable Icon")
    icon_info = page.evaluate("""async (icons) => {
      const out = [];
      for (const i of icons) {
        const res = await fetch(i.src);
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        out.push({ src: i.src, status: res.status, w: bmp.width, h: bmp.height });
      }
      return out;
    }""", m.get("icons", []))
    for ic in icon_info:
        expected = int(ic["src"].split("-")[-1].split(".")[0]) if re.search(r"-(\d+)\.png$", ic["src"]) else None
        ok = ic["status"] == 200 and ic["w"] > 0 and (expected is None or ic["w"] == expected)
        check(ok, f"Icon lädt: {ic['src']} ({ic['w']}x{ic['h']})")

    meta = page.evaluate("""() => ({
      viewport: document.querySelector('meta[name=viewport]')?.content || '',
      theme: document.querySelector('meta[name=theme-color]')?.content || '',
      appleCapable: document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.content || '',
      appleTitle: document.querySelector('meta[name="apple-mobile-web-app-title"]')?.content || '',
      appleIcon: document.querySelector('link[rel="apple-touch-icon"]')?.href || '',
    })""")
    check("viewport-fit=cover" in meta["viewport"], "viewport-fit=cover")
    check("maximum-scale" not in meta["viewport"].replace(" ", ""), "Kein maximum-scale (Zoom erlaubt)")
    check(bool(meta["theme"]), "theme-color Meta")
    check(meta["appleCapable"] == "yes", "apple-mobile-web-app-capable")
    check(bool(meta["appleTitle"]), "apple-mobile-web-app-title")
    apple = page.evaluate("""async (href) => {
      const res = await fetch(href); const bmp = await createImageBitmap(await res.blob());
      return { status: res.status, w: bmp.width, h: bmp.height };
    }""", meta["appleIcon"])
    check(apple["status"] == 200 and apple["w"] == 180 and apple["h"] == 180, "apple-touch-icon 180x180", str(apple))

    sw_status = page.evaluate("async () => (await fetch('/service-worker.js')).status")
    check(sw_status == 200, "service-worker.js lädt (200)")
    page.evaluate("() => navigator.serviceWorker.ready")
    page.reload(wait_until="networkidle")
    controlled = page.evaluate("() => Boolean(navigator.serviceWorker.controller)")
    check(controlled, "Service Worker kontrolliert die Seite")
    login(page)
    wait_pwa_ready(page)
    page.wait_for_function("() => navigator.serviceWorker.controller !== null", timeout=5000)

    # Offline: App-Hülle + gecachte Punkte, keine weiße Seite
    ctx.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector("#main-screen", state="visible", timeout=10000)
    wait_pwa_ready(page)
    check(page.locator("#offline-badge").is_visible(), "Offline-Banner sichtbar")
    check(page.locator(".leaflet-marker-icon").count() >= 1, "Offline: gecachte Punkte sichtbar")
    # Deep-Link offline
    page.goto(BASE + "/irgendein/deep-link", wait_until="domcontentloaded")
    check("Feuerwehr-Kataster" in page.title(), "Offline: Deep-Link fällt auf App-Shell zurück")

    # Offline: neuen Punkt in Warteschlange erfassen
    page.wait_for_selector("#main-screen", state="visible", timeout=10000)
    wait_pwa_ready(page)
    page.locator("#fab-add").click()
    box = page.locator("#map").bounding_box()
    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.wait_for_selector("#form-overlay.open")
    page.locator("#f-name").fill("Offline-Test Teich")
    page.locator("#f-capacity").fill("12345")
    page.locator("#form-save").click()
    page.wait_for_selector("#form-overlay.open", state="hidden", timeout=5000)
    page.wait_for_function("() => document.getElementById('offline-badge').textContent.includes('neuer Punkt')", timeout=5000)
    check(True, "Offline: Punkt landet in Warteschlange (Badge)")
    page.locator("#bottom-nav .nav-btn[data-view=list]").click()
    page.wait_for_selector("#view-list.active")
    pending_rows = page.locator(".mobile-point-row.pending")
    check(pending_rows.count() == 1, "Offline: Warteschlange in Liste sichtbar")
    check("wird übertragen" in pending_rows.first.inner_text(), "Offline: Warteschlange markiert")

    # Offline: bestehenden Punkt bearbeiten -> Update (kein Duplikat)
    page.locator(".mobile-point-row:not(.pending)").first.click()
    page.wait_for_selector("#sheet.open")
    page.locator("#sheet-edit").click()
    page.wait_for_selector("#form-overlay.open")
    page.locator("#f-name").fill("Löschteich Amtshof (geändert)")
    page.locator("#form-save").click()
    page.wait_for_selector("#form-overlay.open", state="hidden", timeout=5000)
    page.wait_for_function("() => document.getElementById('offline-badge').textContent.includes('Änderung')", timeout=5000)
    page.locator("#bottom-nav .nav-btn[data-view=list]").click()
    page.wait_for_selector("#view-list.active")
    page.wait_for_function("() => document.getElementById('mobile-point-list').textContent.includes('geändert')", timeout=5000)
    check("geändert" in page.locator("#mobile-point-list").inner_text(), "Offline: Bearbeitung in Liste sichtbar")
    check(page.locator(".mobile-point-row.pending").count() == 2, "Offline: Bearbeitung markiert bestehenden Punkt (kein Duplikat)")
    ctx.set_offline(False)
    page.evaluate("() => window.dispatchEvent(new Event('online'))")
    page.wait_for_function("() => document.getElementById('offline-badge').textContent.trim() === '' || !document.getElementById('offline-badge').classList.contains('show')", timeout=10000)
    page.locator("#bottom-nav .nav-btn[data-view=list]").click()
    page.wait_for_function("() => !document.querySelector('.mobile-point-row.pending')", timeout=10000)
    check(page.locator(".mobile-point-row.pending").count() == 0, "Online: Warteschlange synchronisiert")
    check("Offline-Test Teich" in page.locator("#mobile-point-list").inner_text(), "Online: neuer Punkt nach Sync vorhanden")
    check(page.locator("#mobile-point-list").inner_text().count("Löschteich Amtshof") == 1, "Online: Bearbeitung ohne Duplikat")

    # Cache-Inhalte: keine Uploads/History/Login
    cache_urls = page.evaluate("""async () => {
      const out = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const req of await cache.keys()) out.push(new URL(req.url).pathname);
      }
      return out;
    }""")
    check(not any(u.startswith("/uploads") for u in cache_urls), "Cache enthält keine /uploads")
    check(not any(u.startswith("/api/points/") for u in cache_urls), "Cache enthält keine Verlaufs-/Einzel-API")
    check(not any("login" in u for u in cache_urls), "Cache enthält keine Login-Antwort")
    ctx.close()


def run_admin_checks(browser):
    print("\n▶ Admin-Web")
    # Mobile
    for w in [320, 390]:
        ctx = browser.new_context(viewport={"width": w, "height": 844}, is_mobile=True, has_touch=True, device_scale_factor=2, locale="de-DE")
        page = ctx.new_page()
        errors = []
        collect_console(page, errors)
        page.goto(BASE + "/admin", wait_until="networkidle")
        check(page.url.endswith("/admin/"), f"Admin {w}px: /admin leitet auf /admin/ um")
        check_labels_visible(page, f"Admin-Login {w}px")
        check_input_font_sizes(page, f"Admin-Login {w}px")
        check_no_horizontal_overflow(page, f"Admin-Login {w}px")
        # Falsches Passwort -> Fehlermeldung (kein Reload)
        page.locator("#login-username").fill(DEMO_USER)
        page.locator("#login-password").fill("falsch")
        page.locator("#login-form button[type=submit]").click()
        page.wait_for_selector("#login-error:not(:empty)", timeout=5000)
        check("falsch" in page.locator("#login-error").inner_text(), f"Admin {w}px: falsche Anmeldung zeigt Fehlermeldung")
        login(page, admin=True)
        page.wait_for_function("() => document.querySelectorAll('.leaflet-marker-icon').length >= 1", timeout=10000)
        check(page.locator("#open-app-link").get_attribute("href") == "/", f"Admin {w}px: Link zur Einsatz-App")
        check_labels_visible(page, f"Admin {w}px")
        check_input_font_sizes(page, f"Admin {w}px")
        check_no_horizontal_overflow(page, f"Admin {w}px")
        check_touch_targets(page, f"Admin {w}px")

        # Neuer Punkt: Platzierungs-Flow muss auch mobil funktionieren
        page.locator("#new-point-btn").click()
        check(page.locator("#placement-banner").is_visible(), f"Admin {w}px: Platzierungshinweis sichtbar")
        box = page.locator("#map").bounding_box()
        page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.wait_for_selector("#form-overlay.open")
        check_labels_visible(page, f"Admin-Formular {w}px")
        check_input_font_sizes(page, f"Admin-Formular {w}px")
        check_no_horizontal_overflow(page, f"Admin-Formular {w}px")
        page.locator("#form-save").click()
        check(page.locator("#form-error").inner_text().strip() != "", f"Admin-Formular {w}px: Inline-Fehler bei leerem Namen")
        page.locator("#form-cancel").click()
        check(not errors, f"Admin {w}px: keine JS-/Konsolenfehler", "; ".join(errors[:3]))
        ctx.close()

    # Desktop 1440 inkl. Screenshot + Interaktionen
    ctx = browser.new_context(viewport={"width": 1440, "height": 900}, locale="de-DE")
    page = ctx.new_page()
    errors = []
    collect_console(page, errors)
    page.goto(BASE + "/admin/", wait_until="networkidle")
    login(page, admin=True)
    page.wait_for_function("() => document.querySelectorAll('.leaflet-marker-icon').length >= 1", timeout=10000)
    check_no_horizontal_overflow(page, "Admin 1440px")
    check_labels_visible(page, "Admin 1440px")
    check(page.locator("#user-admin").is_visible(), "Admin 1440px: Nutzerverwaltung sichtbar")
    # Suche
    page.locator("#point-search").fill("Hydrant")
    check(page.locator(".point-row").count() == 1, "Admin 1440px: Suche filtert Liste")
    page.locator("#point-search").fill("")
    # Detailpanel inkl. Schließen-Button
    page.locator(".point-row").first.click()
    page.wait_for_selector("#detail-panel.open")
    check(page.locator("#detail-phone").inner_text() == "0000 0000000", "Admin 1440px: Telefon im Detailpanel")
    page.locator("#detail-history").click()
    page.wait_for_selector("#history-overlay.open")
    page.wait_for_function("() => !document.getElementById('history-list').textContent.includes('Lade Verlauf')", timeout=5000)
    # Screenshot mit geöffnetem Verlauf? Besser Hauptansicht mit Detailpanel
    page.locator("#history-close").click()
    page.screenshot(path=str(ROOT / "tests" / "ui" / "preview-admin.png"))
    page.locator("#detail-close").click()
    check(page.locator("#detail-panel").is_hidden(), "Admin 1440px: Detailpanel schließt per ✕")
    # Gelöschte Punkte öffnen/schließen
    page.locator("#deleted-points-btn").click()
    page.wait_for_selector("#deleted-points-overlay.open")
    page.wait_for_function("() => !document.getElementById('deleted-points-list').textContent.includes('Lade gelöschte')", timeout=5000)
    page.locator("#deleted-points-close").click()
    # Nutzer anlegen Validierung
    page.locator("#u-username").fill("a")
    page.locator("#u-password").fill("kurz")
    page.locator("#user-submit").click()
    check(page.locator("#user-error").inner_text().strip() != "", "Admin 1440px: Nutzerformular zeigt Inline-Fehler")
    # Passwort ändern mit falschem aktuellem Passwort
    page.locator("#s-current-password").fill("falsch")
    page.locator("#s-new-password").fill("NeuesPasswort123")
    page.locator("#s-new-password-repeat").fill("NeuesPasswort123")
    page.locator("#password-submit").click()
    page.wait_for_selector("#password-error:not(:empty)", timeout=5000)
    check("Aktuelles Passwort" in page.locator("#password-error").inner_text(), "Admin 1440px: Passwortwechsel verlangt aktuelles Passwort")
    check(not errors, "Admin 1440px: keine JS-/Konsolenfehler", "; ".join(errors[:3]))
    ctx.close()


def main():
    server = subprocess.Popen(
        ["node", str(ROOT / "tests" / "ui" / "mock-server.mjs"), str(PORT)],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    try:
        if not wait_for_server():
            print("✘ Mock-Server startet nicht")
            print(server.stdout.read() if server.stdout else "")
            return 1
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            try:
                run_mobile_checks(browser)
                run_desktop_checks(browser)
                run_mobile_screenshot(browser)
                run_pwa_checks(browser)
                run_admin_checks(browser)
            finally:
                browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()

    print(f"\nErgebnis: {passes} bestanden, {len(failures)} fehlgeschlagen")
    for f in failures:
        print("  ✘ " + f)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
