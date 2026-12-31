#!/usr/bin/env python3
"""Live-Check gegen eine echte Instanz (HTTPS, selbstsigniert erlaubt).

Aufruf: python3 tests/ui/live-check.py <base-url> <user> <password> [--pwa]

Prüft Login, Anlegen eines Punkts über die Einsatz-PWA, Detailansicht/Verlauf,
Admin-Web, Manifest/Icons/Service Worker und mit --pwa zusätzlich Offline.
Mutationsfreie Basisprüfung; mit --pwa auf einem localhost-Tunnel (SSH -L)
aufrufen, damit der Service Worker einen Secure Context hat.
"""
import sys
import time

from playwright.sync_api import sync_playwright

failures = []
passes = 0


def check(cond, name, detail=""):
    global passes
    if cond:
        passes += 1
        print(f"  ✔ {name}")
    else:
        failures.append(name + (f": {detail}" if detail else ""))
        print(f"  ✘ {name}{(' – ' + detail) if detail else ''}")


def login(page, user, password, admin=False):
    page.locator("#login-username").fill(user)
    page.locator("#login-password").fill(password)
    page.locator("#login-form button[type=submit]").click()
    page.wait_for_selector("#app-shell.visible" if admin else "#main-screen", state="visible", timeout=15000)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = [a for a in sys.argv[1:] if a.startswith("--")]
    if len(args) < 3:
        print(__doc__)
        return 2
    base, user, password = args[0].rstrip("/"), args[1], args[2]
    pwa_only = "--pwa" in flags

    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--ignore-certificate-errors"])
        ctx = browser.new_context(
            viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
            ignore_https_errors=True, locale="de-DE",
        )
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        def on_console(m):
            if m.type != "error":
                return
            text = m.text
            # Bei selbstsigniertem Zertifikat auf der IP blockiert Chrom den
            # Service Worker (kein Secure Context) – das ist erwartet, siehe README.
            if "Failed to load resource" in text or "SSL certificate error" in text:
                return
            errors.append(text)
        page.on("console", on_console)

        page.goto(base + "/", wait_until="networkidle")
        check(page.locator("h1").first.inner_text() == "Feuerwehr-Kataster", "Login-Seite lädt über HTTPS")
        check(page.locator("#login-username").evaluate("el => getComputedStyle(el).fontSize") == "16px", "Eingabefeld 16px")

        # HTTP→HTTPS-Redirect nur bei direkter IP-URL (nicht beim Tunnel)
        if "://10." in base or "://192.168." in base:
            http_url = base.replace("https://", "http://", 1) + "/"
            import urllib.request
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, req, fp, code, msg, headers, newurl):
                    return None
            opener = urllib.request.build_opener(NoRedirect)
            try:
                opener.open(http_url, timeout=5)
                code, loc = 200, ""
            except urllib.error.HTTPError as e:
                code, loc = e.code, e.headers.get("Location", "")
            check(code in (301, 302, 307, 308) and loc.startswith("https://"), "HTTP leitet auf HTTPS um", f"{code} {loc}")

        manifest = page.evaluate("""async () => {
          const link = document.querySelector('link[rel=manifest]');
          const res = await fetch(link.href);
          return { status: res.status, type: res.headers.get('content-type'), body: await res.json(), href: link.href };
        }""")
        check(manifest["status"] == 200 and "manifest+json" in (manifest["type"] or ""), "Manifest 200 + Content-Type", str(manifest["type"]))
        check(manifest["body"].get("display") == "standalone", "Manifest display=standalone")
        icons = page.evaluate("""async (icons) => {
          const out = [];
          for (const i of icons) { const r = await fetch(i.src); const b = await createImageBitmap(await r.blob()); out.push([i.src, r.status, b.width]); }
          return out;
        }""", manifest["body"].get("icons", []))
        check(all(s == 200 and w > 0 for _, s, w in icons), "alle Manifest-Icons laden", str(icons))
        sw = page.evaluate("async () => { const r = await fetch('/service-worker.js'); return { s: r.status, cc: r.headers.get('cache-control') }; }")
        check(sw["s"] == 200, "service-worker.js erreichbar (200)")
        headers = page.evaluate("""async () => { const r = await fetch('/'); return { csp: r.headers.get('content-security-policy') || '', xcto: r.headers.get('x-content-type-options') || '', xfo: r.headers.get('x-frame-options') || '' }; }""")
        check("script-src 'self'" in headers["csp"], "CSP-Header vorhanden", headers["csp"][:60])
        check(headers["xcto"] == "nosniff" and headers["xfo"] == "DENY", "Security-Header (nosniff/DENY)")

        login(page, user, password)
        page.wait_for_function("() => document.getElementById('map-loading').hidden", timeout=15000)
        page.wait_for_function("() => document.getElementById('wehr-title').textContent === 'Feuerwehr Musterstadt'", timeout=10000)
        check(page.locator("#wehr-title").inner_text() == "Feuerwehr Musterstadt", "Wehrname aus Einstellungen", page.locator("#wehr-title").inner_text())

        if not pwa_only:
            # Neuen Punkt über die echte UI anlegen
            page.locator("#fab-add").click()
            box = page.locator("#map").bounding_box()
            page.mouse.click(box["x"] + box["width"] * 0.35, box["y"] + box["height"] * 0.4)
            page.wait_for_selector("#form-overlay.open")
            page.locator("#f-name").fill("Livetest Löschteich")
            page.locator("#f-category").select_option(label="Löschteich")
            page.locator("#f-capacity").fill("42000")
            page.locator("#f-owner").fill("Gemeinde Musterstadt")
            page.locator("#f-phone").fill("0000 0000000")
            page.locator("#f-key").fill("Schlüsselrohr Test")
            page.locator("#f-checked").fill("2026-12-01")
            page.locator("#form-save").click()
            page.wait_for_selector("#form-overlay.open", state="hidden", timeout=10000)
            page.wait_for_function("() => document.querySelectorAll('.leaflet-marker-icon').length >= 1", timeout=10000)
            check(True, "Punkt über Live-UI angelegt")

            page.locator("#bottom-nav .nav-btn[data-view=list]").click()
            page.wait_for_selector("#view-list.active")
            check("Livetest Löschteich" in page.locator("#mobile-point-list").inner_text(), "Punkt in Liste sichtbar")
            page.locator(".mobile-point-row").first.click()
            page.wait_for_selector("#sheet.open")
            check(page.locator("#sheet-phone").inner_text() == "0000 0000000", "Telefon im Detail-Sheet")
            check(page.locator("#sheet-key").inner_text() == "Schlüsselrohr Test", "Schlüssel-Depot im Detail-Sheet")
            page.locator("#sheet-history").click()
            page.wait_for_function("() => document.getElementById('history-list').textContent.includes('Angelegt')", timeout=8000)
            check(True, "Änderungsverlauf zeigt 'Angelegt'")
            page.locator("#history-close").click()
            check(not errors, "keine JS-/Konsolenfehler (PWA)", "; ".join(errors[:3]))

            # Admin-Web
            actx = browser.new_context(viewport={"width": 1440, "height": 900}, ignore_https_errors=True, locale="de-DE")
            apage = actx.new_page()
            aerrors = []
            apage.on("pageerror", lambda e: aerrors.append(str(e)))
            apage.goto(base + "/admin", wait_until="networkidle")
            check(apage.url.endswith("/admin/"), "/admin leitet auf /admin/ um")
            login(apage, user, password, admin=True)
            apage.wait_for_function("() => document.querySelectorAll('.leaflet-marker-icon').length >= 1", timeout=10000)
            check("Livetest Löschteich" in apage.locator("#point-list").inner_text(), "Punkt in Admin-Liste")
            apage.locator(".point-row").first.click()
            apage.wait_for_selector("#detail-panel.open")
            check(apage.locator("#detail-phone").inner_text() == "0000 0000000", "Admin-Detailpanel zeigt Telefon")
            apage.locator("#detail-close").click()
            check(not aerrors, "keine JS-/Konsolenfehler (Admin)", "; ".join(aerrors[:3]))
            actx.close()
        else:
            # --pwa: Service Worker + Offline (nur mit localhost-Tunnel)
            page.evaluate("""() => Promise.race([navigator.serviceWorker.ready.then(() => true), new Promise(r => setTimeout(() => r(false), 10000))])""")
            page.reload(wait_until="networkidle")
            page.wait_for_function("() => navigator.serviceWorker.controller !== null", timeout=10000)
            check(True, "Service Worker registriert und kontrolliert die Seite")
            page.wait_for_function("() => document.querySelectorAll('.leaflet-marker-icon').length >= 1", timeout=10000)
            ctx.set_offline(True)
            page.reload(wait_until="domcontentloaded")
            page.wait_for_selector("#main-screen", state="visible", timeout=10000)
            page.wait_for_function("() => document.querySelectorAll('.leaflet-marker-icon').length >= 1", timeout=10000)
            check(page.locator("#offline-badge").is_visible(), "Offline-Banner sichtbar")
            check(True, "Offline: App + gecachte Punkte laden")
            ctx.set_offline(False)

        ctx.close()
        browser.close()

    print(f"\nErgebnis: {passes} bestanden, {len(failures)} fehlgeschlagen")
    for f in failures:
        print("  ✘ " + f)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
